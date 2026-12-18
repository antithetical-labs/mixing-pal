#import <AppKit/AppKit.h>
#include <stdbool.h>
#include <stdint.h>
#include <unistd.h>

// Computes the updated NSWindowCollectionBehavior bitmask for a floating
// overlay (Pill / Card) versus a standard window (Setup).
// Clears mutually exclusive AppKit flags so setCollectionBehavior never
// raises NSInternalInconsistencyException.
uint64_t mp_window_compute_collection_behavior(uint64_t current, bool floating_overlay) {
    NSWindowCollectionBehavior behavior = (NSWindowCollectionBehavior)current;
    if (floating_overlay) {
        behavior &= ~(NSWindowCollectionBehaviorMoveToActiveSpace
                    | NSWindowCollectionBehaviorFullScreenPrimary
                    | NSWindowCollectionBehaviorFullScreenNone);
        behavior |= (NSWindowCollectionBehaviorCanJoinAllSpaces
                   | NSWindowCollectionBehaviorFullScreenAuxiliary);
    } else {
        behavior &= ~(NSWindowCollectionBehaviorCanJoinAllSpaces
                    | NSWindowCollectionBehaviorFullScreenAuxiliary);
    }
    return (uint64_t)behavior;
}

uint64_t mp_window_behavior_can_join_all_spaces(void) {
    return (uint64_t)NSWindowCollectionBehaviorCanJoinAllSpaces;
}

uint64_t mp_window_behavior_move_to_active_space(void) {
    return (uint64_t)NSWindowCollectionBehaviorMoveToActiveSpace;
}

uint64_t mp_window_behavior_full_screen_primary(void) {
    return (uint64_t)NSWindowCollectionBehaviorFullScreenPrimary;
}

uint64_t mp_window_behavior_full_screen_auxiliary(void) {
    return (uint64_t)NSWindowCollectionBehaviorFullScreenAuxiliary;
}

uint64_t mp_window_behavior_full_screen_none(void) {
    return (uint64_t)NSWindowCollectionBehaviorFullScreenNone;
}

// Visibility action codes returned by mp_window_visibility_action:
// 0 = no-op, 1 = show (orderFrontRegardless), 2 = hide (orderOut)
enum {
    MP_VIS_NOOP = 0,
    MP_VIS_SHOW = 1,
    MP_VIS_HIDE = 2,
};

// Pure decision rule for Live-scoped floating visibility:
// Because CanJoinAllSpaces pins the floating companion across Spaces so it can
// appear over full-screen Ableton Live, hide it while another app (Chrome,
// Slack, Finder, etc.) is frontmost and Live is running, then restore it
// automatically when returning to Live (or when Live quits or Setup opens).
// When Mixing Pal itself launches an external flow (file picker, System
// Settings, billing/terms page), `hold_auto_hide` suppresses hiding until the
// producer returns to Live or Mixing Pal.
int32_t mp_window_visibility_action(
    bool floating_overlay,
    bool live_running,
    bool frontmost_is_live,
    bool frontmost_is_self,
    bool hidden_by_observer,
    bool app_hidden,
    bool hold_auto_hide
) {
    if (app_hidden) {
        return MP_VIS_NOOP;
    }
    if (!floating_overlay || !live_running) {
        return hidden_by_observer ? MP_VIS_SHOW : MP_VIS_NOOP;
    }
    if (frontmost_is_live || frontmost_is_self) {
        return hidden_by_observer ? MP_VIS_SHOW : MP_VIS_NOOP;
    }
    if (hold_auto_hide) {
        return MP_VIS_NOOP;
    }
    return hidden_by_observer ? MP_VIS_NOOP : MP_VIS_HIDE;
}

static bool is_live_companion_app(NSRunningApplication *app) {
    if (!app) return false;
    NSString *bid = app.bundleIdentifier;
    if (!bid) return false;
    NSString *lower = [bid lowercaseString];
    // Treat Ableton Live and Max for Live editor windows as the Live workspace.
    return [lower hasPrefix:@"com.ableton.live"] || [lower isEqualToString:@"com.cycling74.max"];
}

static bool any_ableton_live_running_excluding(pid_t excluded_pid) {
    for (NSRunningApplication *app in [NSWorkspace sharedWorkspace].runningApplications) {
        if (excluded_pid > 0 && app.processIdentifier == excluded_pid) {
            continue;
        }
        if (!app.terminated && app.bundleIdentifier &&
            [[app.bundleIdentifier lowercaseString] hasPrefix:@"com.ableton.live"]) {
            return true;
        }
    }
    return false;
}

@interface MpSpaceController : NSObject
@property (nonatomic, weak) NSWindow *window;
@property (nonatomic, assign) BOOL floatingOverlay;
@property (nonatomic, assign) BOOL hiddenByObserver;
@property (nonatomic, assign) BOOL holdAutoHide;
@property (nonatomic, assign) BOOL sawExternalWhileHeld;
@property (nonatomic, assign) BOOL observing;
+ (instancetype)shared;
- (void)attachWindow:(NSWindow *)win floating:(BOOL)floating;
- (void)clearAutoHide;
- (void)holdAutoHideUntilReturn;
- (void)syncVisibilityExcludingPid:(pid_t)excludedPid;
@end

@implementation MpSpaceController

+ (instancetype)shared {
    static MpSpaceController *instance = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        instance = [[MpSpaceController alloc] init];
    });
    return instance;
}

- (void)ensureObserving {
    if (self.observing) return;
    self.observing = YES;
    NSNotificationCenter *wsCenter = [NSWorkspace sharedWorkspace].notificationCenter;
    [wsCenter addObserver:self
                 selector:@selector(handleWorkspaceNotification:)
                     name:NSWorkspaceDidActivateApplicationNotification
                   object:nil];
    [wsCenter addObserver:self
                 selector:@selector(handleWorkspaceNotification:)
                     name:NSWorkspaceActiveSpaceDidChangeNotification
                   object:nil];
    [wsCenter addObserver:self
                 selector:@selector(handleWorkspaceNotification:)
                     name:NSWorkspaceDidTerminateApplicationNotification
                   object:nil];
}

- (void)handleWorkspaceNotification:(NSNotification *)note {
    pid_t terminatedPid = 0;
    if ([note.name isEqualToString:NSWorkspaceDidTerminateApplicationNotification]) {
        NSRunningApplication *terminated = note.userInfo[NSWorkspaceApplicationKey];
        if (terminated) {
            terminatedPid = terminated.processIdentifier;
        }
    }
    [self syncVisibilityExcludingPid:terminatedPid];
}

- (void)attachWindow:(NSWindow *)win floating:(BOOL)floating {
    self.window = win;
    self.floatingOverlay = floating;
    [self ensureObserving];
    [self syncVisibilityExcludingPid:0];
}

- (void)clearAutoHide {
    self.hiddenByObserver = NO;
    self.holdAutoHide = NO;
    self.sawExternalWhileHeld = NO;
}

- (void)holdAutoHideUntilReturn {
    self.holdAutoHide = YES;
    self.sawExternalWhileHeld = NO;
}

- (void)syncVisibilityExcludingPid:(pid_t)excludedPid {
    NSWindow *win = self.window;
    if (!win) return;

    bool appHidden = [NSApp isHidden] ? true : false;
    NSRunningApplication *frontmost = [NSWorkspace sharedWorkspace].frontmostApplication;
    bool frontmostIsSelf = (frontmost != nil && frontmost.processIdentifier == getpid());
    bool frontmostIsLive =
        (frontmost != nil && !(excludedPid > 0 && frontmost.processIdentifier == excludedPid) &&
         is_live_companion_app(frontmost));
    bool liveRunning = any_ableton_live_running_excluding(excludedPid);

    if (self.holdAutoHide) {
        if (!frontmostIsLive && !frontmostIsSelf) {
            self.sawExternalWhileHeld = YES;
        } else if (self.sawExternalWhileHeld) {
            self.holdAutoHide = NO;
            self.sawExternalWhileHeld = NO;
        }
    }

    int32_t action = mp_window_visibility_action(
        self.floatingOverlay ? true : false,
        liveRunning,
        frontmostIsLive,
        frontmostIsSelf,
        self.hiddenByObserver ? true : false,
        appHidden,
        self.holdAutoHide ? true : false
    );

    if (action == MP_VIS_HIDE) {
        self.hiddenByObserver = YES;
        [win orderOut:nil];
    } else if (action == MP_VIS_SHOW) {
        self.hiddenByObserver = NO;
        // Never steal keyboard focus from Ableton Live when reappearing.
        [win orderFrontRegardless];
    }
}

@end

static void apply_space_behavior(NSWindow *win, bool floating_overlay) {
    uint64_t current = (uint64_t)[win collectionBehavior];
    uint64_t next = mp_window_compute_collection_behavior(current, floating_overlay);
    if (next != current) {
        [win setCollectionBehavior:(NSWindowCollectionBehavior)next];
    }
    // Keep the floating companion visible when Ableton Live takes focus.
    [win setHidesOnDeactivate:NO];
    [[MpSpaceController shared] attachWindow:win floating:floating_overlay ? YES : NO];
}

void mp_window_set_space_behavior(void *ns_window_ptr, bool floating_overlay) {
    if (!ns_window_ptr) return;
    @autoreleasepool {
        NSWindow *win = (__bridge NSWindow *)ns_window_ptr;
        if ([NSThread isMainThread]) {
            apply_space_behavior(win, floating_overlay);
        } else {
            dispatch_async(dispatch_get_main_queue(), ^{
                apply_space_behavior(win, floating_overlay);
            });
        }
    }
}

void mp_window_clear_auto_hide(void) {
    @autoreleasepool {
        if ([NSThread isMainThread]) {
            [[MpSpaceController shared] clearAutoHide];
        } else {
            dispatch_async(dispatch_get_main_queue(), ^{
                [[MpSpaceController shared] clearAutoHide];
            });
        }
    }
}

void mp_window_hold_auto_hide(void) {
    @autoreleasepool {
        if ([NSThread isMainThread]) {
            [[MpSpaceController shared] holdAutoHideUntilReturn];
        } else {
            dispatch_async(dispatch_get_main_queue(), ^{
                [[MpSpaceController shared] holdAutoHideUntilReturn];
            });
        }
    }
}
