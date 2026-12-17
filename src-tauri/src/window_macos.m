#import <AppKit/AppKit.h>
#include <stdbool.h>
#include <stdint.h>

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

static void apply_space_behavior(NSWindow *win, bool floating_overlay) {
    uint64_t current = (uint64_t)[win collectionBehavior];
    uint64_t next = mp_window_compute_collection_behavior(current, floating_overlay);
    if (next != current) {
        [win setCollectionBehavior:(NSWindowCollectionBehavior)next];
    }
    // Keep the floating companion visible when Ableton Live takes focus.
    [win setHidesOnDeactivate:NO];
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
