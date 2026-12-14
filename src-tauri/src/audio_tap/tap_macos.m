#import <Foundation/Foundation.h>
#import <CoreAudio/CoreAudio.h>
#import <CoreAudio/AudioHardwareTapping.h>
#import <CoreAudio/CATapDescription.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef void (*MpAudioCallback)(const float *interleaved, uint32_t frame_count, uint32_t channels, void *ctx);

typedef struct MpAudioTapHandle {
    AudioObjectID tap_id;
    AudioObjectID agg_id;
    AudioDeviceIOProcID io_proc_id;
    uint32_t channels;
    MpAudioCallback callback;
    void *ctx;
} MpAudioTapHandle;

bool mp_audio_tap_supported(void) {
    if (@available(macOS 14.2, *)) {
        return true;
    }
    return false;
}

int32_t mp_audio_tap_find_live(uint32_t *out_obj_id, int32_t *out_pid) {
    if (!out_obj_id || !out_pid) return -1;
    *out_obj_id = kAudioObjectUnknown;
    *out_pid = 0;

    if (@available(macOS 14.2, *)) {
        @autoreleasepool {
            AudioObjectPropertyAddress addr = {
                kAudioHardwarePropertyProcessObjectList,
                kAudioObjectPropertyScopeGlobal,
                kAudioObjectPropertyElementMain
            };
            UInt32 size = 0;
            OSStatus err = AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &addr, 0, NULL, &size);
            if (err != noErr || size < sizeof(AudioObjectID)) return 0;

            UInt32 count = size / sizeof(AudioObjectID);
            AudioObjectID *ids = (AudioObjectID *)calloc(count, sizeof(AudioObjectID));
            if (!ids) return -1;

            err = AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, 0, NULL, &size, ids);
            if (err != noErr) {
                free(ids);
                return 0;
            }

            AudioObjectID best_obj = kAudioObjectUnknown;
            pid_t best_pid = 0;
            UInt32 best_running = 0;

            for (UInt32 i = 0; i < count; i++) {
                CFStringRef bundle = NULL;
                UInt32 bsize = sizeof(bundle);
                AudioObjectPropertyAddress baddr = {
                    kAudioProcessPropertyBundleID,
                    kAudioObjectPropertyScopeGlobal,
                    kAudioObjectPropertyElementMain
                };
                if (AudioObjectGetPropertyData(ids[i], &baddr, 0, NULL, &bsize, &bundle) != noErr || !bundle) {
                    continue;
                }
                NSString *bid = (__bridge_transfer NSString *)bundle;
                NSString *lower = [bid lowercaseString];
                if (![lower hasPrefix:@"com.ableton.live"]) {
                    continue;
                }

                pid_t pid = 0;
                UInt32 psize = sizeof(pid);
                AudioObjectPropertyAddress paddr = {
                    kAudioProcessPropertyPID,
                    kAudioObjectPropertyScopeGlobal,
                    kAudioObjectPropertyElementMain
                };
                AudioObjectGetPropertyData(ids[i], &paddr, 0, NULL, &psize, &pid);

                UInt32 running_out = 0;
                UInt32 rsize = sizeof(running_out);
                AudioObjectPropertyAddress raddr = {
                    kAudioProcessPropertyIsRunningOutput,
                    kAudioObjectPropertyScopeGlobal,
                    kAudioObjectPropertyElementMain
                };
                AudioObjectGetPropertyData(ids[i], &raddr, 0, NULL, &rsize, &running_out);

                if (best_obj == kAudioObjectUnknown || (running_out && !best_running)) {
                    best_obj = ids[i];
                    best_pid = pid;
                    best_running = running_out;
                }
            }

            free(ids);
            if (best_obj != kAudioObjectUnknown) {
                *out_obj_id = best_obj;
                *out_pid = (int32_t)best_pid;
                return 1;
            }
            return 0;
        }
    }
    return 0;
}

static OSStatus mp_tap_io_proc(
    AudioObjectID inDevice,
    const AudioTimeStamp *inNow,
    const AudioBufferList *inInputData,
    const AudioTimeStamp *inInputTime,
    AudioBufferList *outOutputData,
    const AudioTimeStamp *inOutputTime,
    void *inClientData
) {
    (void)inDevice;
    (void)inNow;
    (void)inInputTime;
    (void)outOutputData;
    (void)inOutputTime;

    MpAudioTapHandle *h = (MpAudioTapHandle *)inClientData;
    if (!h || !h->callback || !inInputData || inInputData->mNumberBuffers == 0) {
        return noErr;
    }

    // Interleaved stereo or mono in buffer 0.
    if (inInputData->mNumberBuffers == 1) {
        const AudioBuffer *buf = &inInputData->mBuffers[0];
        if (!buf->mData || buf->mDataByteSize < sizeof(float)) return noErr;
        UInt32 ch = buf->mNumberChannels > 0 ? buf->mNumberChannels : h->channels;
        if (ch == 0) return noErr;
        UInt32 frames = (buf->mDataByteSize / sizeof(float)) / ch;
        if (frames == 0) return noErr;
        if (ch == 2) {
            h->callback((const float *)buf->mData, frames, 2, h->ctx);
        } else if (ch == 1) {
            // Up-mix mono to stereo into a stack chunk with zero heap allocation.
            const float *src = (const float *)buf->mData;
            float scratch[1024];
            UInt32 pos = 0;
            while (pos < frames) {
                UInt32 n = frames - pos;
                if (n > 512) n = 512;
                for (UInt32 i = 0; i < n; i++) {
                    float s = src[pos + i];
                    scratch[2 * i] = s;
                    scratch[2 * i + 1] = s;
                }
                h->callback(scratch, n, 2, h->ctx);
                pos += n;
            }
        }
        return noErr;
    }

    // Non-interleaved stereo (two mono buffers: L in 0, R in 1).
    const AudioBuffer *bl = &inInputData->mBuffers[0];
    const AudioBuffer *br = &inInputData->mBuffers[1];
    if (!bl->mData || !br->mData) return noErr;
    UInt32 frames_l = bl->mDataByteSize / sizeof(float);
    UInt32 frames_r = br->mDataByteSize / sizeof(float);
    UInt32 frames = frames_l < frames_r ? frames_l : frames_r;
    if (frames == 0) return noErr;

    const float *l = (const float *)bl->mData;
    const float *r = (const float *)br->mData;
    float scratch[1024];
    UInt32 pos = 0;
    while (pos < frames) {
        UInt32 n = frames - pos;
        if (n > 512) n = 512;
        for (UInt32 i = 0; i < n; i++) {
            scratch[2 * i] = l[pos + i];
            scratch[2 * i + 1] = r[pos + i];
        }
        h->callback(scratch, n, 2, h->ctx);
        pos += n;
    }
    return noErr;
}

MpAudioTapHandle *mp_audio_tap_start(
    uint32_t proc_obj_id,
    MpAudioCallback cb,
    void *ctx,
    uint32_t *out_rate,
    uint32_t *out_channels,
    int32_t *out_status
) {
    if (out_status) *out_status = -1;
    if (out_rate) *out_rate = 0;
    if (out_channels) *out_channels = 0;
    if (!cb || proc_obj_id == kAudioObjectUnknown) return NULL;

    if (@available(macOS 14.2, *)) {
        @autoreleasepool {
            CATapDescription *desc = [[CATapDescription alloc] initStereoMixdownOfProcesses:@[@(proc_obj_id)]];
            desc.name = @"Mixing Pal Live Listener";
            desc.muteBehavior = CATapUnmuted;
            desc.privateTap = YES;

            AudioObjectID tap_id = kAudioObjectUnknown;
            OSStatus err = AudioHardwareCreateProcessTap(desc, &tap_id);
            if (err != noErr) {
                if (out_status) *out_status = (int32_t)err;
                return NULL;
            }

            CFStringRef tap_uid = NULL;
            UInt32 uid_size = sizeof(tap_uid);
            AudioObjectPropertyAddress uid_addr = {
                kAudioTapPropertyUID,
                kAudioObjectPropertyScopeGlobal,
                kAudioObjectPropertyElementMain
            };
            err = AudioObjectGetPropertyData(tap_id, &uid_addr, 0, NULL, &uid_size, &tap_uid);
            if (err != noErr || !tap_uid) {
                if (out_status) *out_status = (int32_t)err;
                AudioHardwareDestroyProcessTap(tap_id);
                return NULL;
            }
            NSString *uid_str = (__bridge_transfer NSString *)tap_uid;

            AudioStreamBasicDescription fmt = {0};
            UInt32 fmt_size = sizeof(fmt);
            AudioObjectPropertyAddress fmt_addr = {
                kAudioTapPropertyFormat,
                kAudioObjectPropertyScopeGlobal,
                kAudioObjectPropertyElementMain
            };
            AudioObjectGetPropertyData(tap_id, &fmt_addr, 0, NULL, &fmt_size, &fmt);
            uint32_t rate = fmt.mSampleRate > 0.0 ? (uint32_t)(fmt.mSampleRate + 0.5) : 48000;
            uint32_t channels = 2;

            NSDictionary *agg_desc = @{
                @kAudioAggregateDeviceNameKey: @"Mixing Pal Tap",
                @kAudioAggregateDeviceUIDKey: [[NSUUID UUID] UUIDString],
                @kAudioAggregateDeviceIsPrivateKey: @YES,
                @kAudioAggregateDeviceTapAutoStartKey: @YES,
                @kAudioAggregateDeviceTapListKey: @[
                    @{
                        @kAudioSubTapUIDKey: uid_str,
                        @kAudioSubTapDriftCompensationKey: @YES,
                    }
                ]
            };

            AudioObjectID agg_id = kAudioObjectUnknown;
            err = AudioHardwareCreateAggregateDevice((__bridge CFDictionaryRef)agg_desc, &agg_id);
            if (err != noErr) {
                if (out_status) *out_status = (int32_t)err;
                AudioHardwareDestroyProcessTap(tap_id);
                return NULL;
            }

            MpAudioTapHandle *handle = (MpAudioTapHandle *)calloc(1, sizeof(MpAudioTapHandle));
            if (!handle) {
                AudioHardwareDestroyAggregateDevice(agg_id);
                AudioHardwareDestroyProcessTap(tap_id);
                return NULL;
            }
            handle->tap_id = tap_id;
            handle->agg_id = agg_id;
            handle->channels = channels;
            handle->callback = cb;
            handle->ctx = ctx;

            err = AudioDeviceCreateIOProcID(agg_id, mp_tap_io_proc, handle, &handle->io_proc_id);
            if (err != noErr) {
                if (out_status) *out_status = (int32_t)err;
                free(handle);
                AudioHardwareDestroyAggregateDevice(agg_id);
                AudioHardwareDestroyProcessTap(tap_id);
                return NULL;
            }

            err = AudioDeviceStart(agg_id, handle->io_proc_id);
            if (err != noErr) {
                if (out_status) *out_status = (int32_t)err;
                AudioDeviceDestroyIOProcID(agg_id, handle->io_proc_id);
                free(handle);
                AudioHardwareDestroyAggregateDevice(agg_id);
                AudioHardwareDestroyProcessTap(tap_id);
                return NULL;
            }

            if (out_rate) *out_rate = rate;
            if (out_channels) *out_channels = channels;
            if (out_status) *out_status = 0;
            return handle;
        }
    }
    return NULL;
}

void mp_audio_tap_stop(MpAudioTapHandle *handle) {
    if (!handle) return;
    if (@available(macOS 14.2, *)) {
        if (handle->agg_id != kAudioObjectUnknown && handle->io_proc_id != NULL) {
            AudioDeviceStop(handle->agg_id, handle->io_proc_id);
            AudioDeviceDestroyIOProcID(handle->agg_id, handle->io_proc_id);
        }
        if (handle->agg_id != kAudioObjectUnknown) {
            AudioHardwareDestroyAggregateDevice(handle->agg_id);
        }
        if (handle->tap_id != kAudioObjectUnknown) {
            AudioHardwareDestroyProcessTap(handle->tap_id);
        }
    }
    free(handle);
}
