#!/usr/bin/env python3
"""Convert a Live set (.als) into an eval fixture: the JSON shape shared/*-set.json
uses, which the Rust evals serve through their fake Live.

Usage:
  python3 -I scripts/evals/als_to_fixture.py SET.als GOAL OUT.json

What the fixture carries: tempo, key, time signature, locators, the arrangement
loop, each track's name, volume, mute, solo, devices (with Rack chains and Drum
Rack pad notes), session clips, arrangement clips with their markers, and every
MIDI note a clip can play (pitch and start only).

What it leaves out, so the fake Live answers these as unreadable or default:
device parameters other than Device On, return tracks, the main track's
devices, note lengths and velocities, automation, audio samples, and clip mute.
A device shows its user name when it has one, else its device type, where Live
would show a loaded preset's name.
"""
import gzip
import json
import math
import sys
import xml.etree.ElementTree as ET

# Live's class names for devices, as Live labels them in the browser.
DISPLAY = {
    "DrumGroupDevice": "Drum Rack", "InstrumentGroupDevice": "Instrument Rack",
    "AudioEffectGroupDevice": "Audio Effect Rack", "MidiEffectGroupDevice": "MIDI Effect Rack",
    "OriginalSimpler": "Simpler", "MultiSampler": "Sampler", "Operator": "Operator", "Drift": "Drift",
    "InstrumentMeld": "Meld", "InstrumentVector": "Wavetable", "UltraAnalog": "Analog", "Collision": "Collision",
    "StringStudio": "Tension", "LoungeLizard": "Electric", "MxDeviceInstrument": "Max Instrument",
    "MxDeviceAudioEffect": "Max Audio Effect", "MxDeviceMidiEffect": "Max MIDI Effect",
    "MidiArpeggiator": "Arpeggiator", "MidiScale": "Scale", "MidiChord": "Chord", "MidiNoteLength": "Note Length",
    "MidiPitcher": "Pitch", "MidiRandom": "Random", "MidiVelocity": "Velocity",
    "StereoGain": "Utility", "Eq8": "EQ Eight", "Compressor2": "Compressor", "GlueCompressor": "Glue Compressor",
    "MultibandDynamics": "Multiband Dynamics", "AutoFilter": "Auto Filter", "Reverb": "Reverb",
    "Hybrid": "Hybrid Reverb", "Delay": "Delay", "GrainDelay": "Grain Delay", "Chorus2": "Chorus-Ensemble",
    "Roar": "Roar", "Saturator": "Saturator", "Erosion": "Erosion", "Vinyl": "Vinyl Distortion",
    "Vocoder": "Vocoder", "AutoPan": "Auto Pan", "Echo": "Echo", "Cabinet": "Cabinet", "BeatRepeat": "Beat Repeat",
    "Limiter": "Limiter", "Gate": "Gate", "Overdrive": "Overdrive", "Redux2": "Redux", "PhaserNew": "Phaser-Flanger",
    "Shifter": "Shifter", "Tuner": "Tuner", "Spectrum": "Spectrum", "DrumBuss": "Drum Buss", "Pedal": "Pedal",
}
INSTRUMENTS = {"DrumGroupDevice", "InstrumentGroupDevice", "OriginalSimpler", "MultiSampler", "Operator", "Drift",
               "InstrumentMeld", "InstrumentVector", "UltraAnalog", "Collision", "StringStudio", "LoungeLizard",
               "MxDeviceInstrument", "InstrumentImpulse", "PluginDevice"}
RACKS = {"DrumGroupDevice", "InstrumentGroupDevice", "AudioEffectGroupDevice", "MidiEffectGroupDevice"}


def value(node, path, default=None):
    found = node.find(path)
    return found.get("Value") if found is not None else default


def kind(cls):
    """Live's Device.type: 1 instrument, 2 audio effect, 4 MIDI effect."""
    if cls in INSTRUMENTS:
        return 1
    return 4 if cls.startswith("Midi") or cls == "MxDeviceMidiEffect" else 2


def device_name(device):
    return value(device, "UserName") or DISPLAY.get(device.tag, device.tag)


def chains(rack):
    out = []
    for branch in rack.find("Branches"):
        name = value(branch, "Name/EffectiveName") or value(branch, "Name/UserName") or ""
        # A Drum Rack stores each pad's note as 128 minus the MIDI note.
        received = value(branch, "BranchInfo/ReceivingNote")
        inner = branch.findall("DeviceChain/*/Devices/*") or branch.findall("DeviceChain/Devices/*")
        chain = {"name": name, "devices": [DISPLAY.get(d.tag, d.tag) for d in inner]}
        if rack.tag == "DrumGroupDevice" and received is not None:
            chain["note"] = 128 - int(received)
        out.append(chain)
    return out


def markers(clip):
    """Loop region and start/end markers in clip time, and the span of notes a clip can play."""
    loop = clip.find("Loop")
    start, end = float(value(loop, "LoopStart")), float(value(loop, "LoopEnd"))
    if value(loop, "LoopOn") == "true":
        first = start + float(value(loop, "StartRelative", "0"))
        entry = {"loop": [start, end], "sourceStart": first, "sourceEnd": float(value(loop, "OutMarker", end))}
        return entry, (min(first, start), end)
    return {"sourceStart": start, "sourceEnd": end}, (start, end)


def notes(clip, span):
    out = []
    for key_track in clip.findall("Notes/KeyTracks/KeyTrack"):
        pitch = int(value(key_track, "MidiKey"))
        for note in key_track.findall("Notes/MidiNoteEvent"):
            at = float(note.get("Time"))
            if note.get("IsEnabled", "true") == "true" and span[0] <= at < span[1]:
                out.append({"pitch": pitch, "start": round(at, 4)})
    return sorted(out, key=lambda n: (n["start"], n["pitch"]))


def track(node):
    mixer = node.find("DeviceChain/Mixer")
    level = float(value(mixer, "Volume/Manual", "1"))
    devices = node.findall("DeviceChain/DeviceChain/Devices/*")
    out = {
        "name": value(node, "Name/EffectiveName"),
        "volumeDb": f"{20 * math.log10(level):.1f} dB" if level > 0 else "-inf dB",
        "mute": value(mixer, "Speaker/Manual") == "false",
        "solo": value(mixer, "SoloSink") == "true",
        "midi": node.tag == "MidiTrack",
        "silent": False,
        "devices": [device_name(d) for d in devices],
        "racks": [d.tag in RACKS for d in devices],
        "kinds": [kind(d.tag) for d in devices],
        "classes": [d.tag for d in devices],
        "clips": [], "notes": {}, "arrangement": [], "arrangementNotes": {},
        "deviceDetail": {
            str(i): {"params": [["Device On", "On" if value(d, "On/Manual") == "true" else "Off"]], "chains": chains(d)}
            for i, d in enumerate(devices) if d.tag in RACKS
        },
    }
    for slot, holder in enumerate(node.findall("DeviceChain/MainSequencer/ClipSlotList/ClipSlot")):
        clip = holder.find("ClipSlot/Value/*")
        if clip is None:
            continue
        entry, span = markers(clip)
        out["clips"].append({"slot": slot, "name": value(clip, "Name"), **entry})
        if clip.tag == "MidiClip":
            out["notes"][str(slot)] = notes(clip, span)
    placed = node.findall("DeviceChain/MainSequencer/ClipTimeable/ArrangerAutomation/Events/*") \
        + node.findall("DeviceChain/MainSequencer/Sample/ArrangerAutomation/Events/*")
    placed = sorted(placed, key=lambda c: float(value(c, "CurrentStart")))
    for index, clip in enumerate(placed):
        if value(clip, "Disabled") == "true":
            print(f"warning: {out['name']} clip {value(clip, 'Name')!r} is muted; the fixture plays it", file=sys.stderr)
        start = float(value(clip, "CurrentStart"))
        entry, span = markers(clip)
        out["arrangement"].append({"name": value(clip, "Name"), "start": start,
                                   "length": float(value(clip, "CurrentEnd")) - start, **entry})
        if clip.tag == "MidiClip":
            out["arrangementNotes"][str(index)] = notes(clip, span)
    return out


def convert(path, goal):
    live = ET.fromstring(gzip.open(path).read()).find("LiveSet")
    signatures = live.findall(".//MainTrack//TimeSignature//EnumEvent") + live.findall(".//MasterTrack//TimeSignature//EnumEvent")
    encoded = int(signatures[0].get("Value")) if signatures else 201
    cues = sorted((float(value(c, "Time")), value(c, "Name")) for c in live.findall("Locators/Locators/Locator"))
    tracks = [t for t in live.find("Tracks") if t.tag in ("MidiTrack", "AudioTrack", "GroupTrack")]
    return {
        "goal": goal,
        "song": {
            "tempo": round(float(value(live, ".//MainTrack//Tempo/Manual") or value(live, ".//MasterTrack//Tempo/Manual")), 2),
            "isPlaying": False,
            "rootNote": int(value(live, "ScaleInformation/Root", "0")),
            "scaleName": ["Major", "Minor", "Dorian", "Mixolydian", "Lydian", "Phrygian", "Locrian"][int(value(live, "ScaleInformation/Name", "0"))],
            # Live stores a meter as (numerator - 1) + 99 * log2(denominator).
            "signatureNumerator": encoded % 99 + 1,
            "signatureDenominator": 2 ** (encoded // 99),
            "selectedTrack": None,
            "scriptVersion": 17,
            "cuePoints": [{"name": name, "time": time} for time, name in cues],
            "cuePointsTotal": len(cues),
            "setId": None, "setName": None, "setPath": None,
            "loop": value(live, "Transport/LoopOn") == "true",
            "loopStart": float(value(live, "Transport/LoopStart", "0")),
            "loopLength": float(value(live, "Transport/LoopLength", "16")),
        },
        "tracks": [track(t) for t in tracks],
    }


if __name__ == "__main__":
    set_path, goal, out = sys.argv[1:4]
    with open(out, "w") as f:
        json.dump(convert(set_path, goal), f)
