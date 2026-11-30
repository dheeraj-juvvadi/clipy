// Names from your screen (Settings → Transcription → Dictionary, off by
// default): one still of the frontmost window that is not Clipy's, its text
// read with Vision, and the people, organisations and places in it found
// with NaturalLanguage's name tagger. Everything runs on this Mac. The image
// and the text exist only in memory inside this call; only the tagged names
// are returned, and the Rust side keeps them in memory for one take.
//
// Called from a background thread (`clipy-screen-names`), never the main
// thread. It touches no AppKit, NSWorkspace or Accessibility API and never
// looks at a Clipy window: the window is chosen from CoreGraphics' on-screen
// list with Clipy's own pid excluded (background threads never touch
// Clipy's own UI through AppKit or AX).
//
// The capture uses SCScreenshotManager (macOS 14+), never the legacy
// CGWindowListCreateImage, which macOS 15 attributes as a lingering screen
// capture after the picker session ends. Older systems get no names.

#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <Vision/Vision.h>
#import <NaturalLanguage/NaturalLanguage.h>
#include <stdlib.h>
#include <string.h>

// Long edge of the still, in pixels. Enough for Vision to read UI text at
// Retina scale, small enough to recognise in a few hundred milliseconds.
static const double kMaxLongEdge = 1800;
// Raw names returned at most; the Rust side ranks and keeps far fewer.
static const NSUInteger kMaxRawNames = 400;
// Windows smaller than this are palettes, badges or tooltips.
static const CGFloat kMinWidth = 120;
static const CGFloat kMinHeight = 80;

static char *Json(NSDictionary *object) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:object options:0 error:nil];
    NSString *text = data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : nil;
    return strdup(text.UTF8String ?: "{\"error\":\"encode\"}");
}

// Reasons are fixed words, never screen content, so the caller may log them.
static char *Fail(NSString *reason) { return Json(@{@"error": reason}); }

static dispatch_time_t Until(CFAbsoluteTime deadline) {
    double left = deadline - CFAbsoluteTimeGetCurrent();
    if (left < 0) left = 0;
    return dispatch_time(DISPATCH_TIME_NOW, (int64_t)(left * NSEC_PER_SEC));
}

// Holds the still. A completion handler that arrives after the caller gave
// up still lands here, and dealloc releases the image either way.
@interface ClipyScreenShot : NSObject {
@public
    CGImageRef image;
}
@end

@implementation ClipyScreenShot
- (void)dealloc {
    if (image) CGImageRelease(image);
}
@end

// The topmost ordinary window another process owns. CoreGraphics lists
// on-screen windows front to back, so the first match is the one in front.
static CGWindowID FrontmostForeignWindow(pid_t exclude) {
    CFArrayRef list = CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
    if (!list) return kCGNullWindowID;
    NSArray *windows = CFBridgingRelease(list);
    for (NSDictionary *info in windows) {
        NSNumber *layer = info[(__bridge NSString *)kCGWindowLayer];
        NSNumber *pid = info[(__bridge NSString *)kCGWindowOwnerPID];
        NSNumber *number = info[(__bridge NSString *)kCGWindowNumber];
        NSNumber *alpha = info[(__bridge NSString *)kCGWindowAlpha];
        NSDictionary *bounds = info[(__bridge NSString *)kCGWindowBounds];
        if (![layer isKindOfClass:NSNumber.class] || ![pid isKindOfClass:NSNumber.class] ||
            ![number isKindOfClass:NSNumber.class]) continue;
        if (layer.intValue != 0 || pid.intValue == exclude) continue;
        if ([alpha isKindOfClass:NSNumber.class] && alpha.doubleValue <= 0.01) continue;
        CGRect rect = CGRectZero;
        if (![bounds isKindOfClass:NSDictionary.class] ||
            !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bounds, &rect)) continue;
        if (rect.size.width < kMinWidth || rect.size.height < kMinHeight) continue;
        return (CGWindowID)number.unsignedIntValue;
    }
    return kCGNullWindowID;
}

// One still of `windowID`, or nil with `reason` set.
API_AVAILABLE(macos(14.0))
static ClipyScreenShot *CaptureWindow(CGWindowID windowID, CFAbsoluteTime deadline, NSString **reason) {
    __block SCShareableContent *content = nil;
    dispatch_semaphore_t listed = dispatch_semaphore_create(0);
    [SCShareableContent getShareableContentExcludingDesktopWindows:YES
                                               onScreenWindowsOnly:YES
                                                 completionHandler:^(SCShareableContent *found, NSError *error) {
        (void)error;
        content = found;
        dispatch_semaphore_signal(listed);
    }];
    if (dispatch_semaphore_wait(listed, Until(deadline)) != 0) {
        *reason = @"timeout";
        return nil;
    }
    SCWindow *window = nil;
    for (SCWindow *candidate in content.windows) {
        if (candidate.windowID == windowID) {
            window = candidate;
            break;
        }
    }
    if (!window) {
        *reason = @"window";
        return nil;
    }
    SCContentFilter *filter = [[SCContentFilter alloc] initWithDesktopIndependentWindow:window];
    SCStreamConfiguration *config = [[SCStreamConfiguration alloc] init];
    double scale = filter.pointPixelScale > 0 ? filter.pointPixelScale : 2;
    double width = window.frame.size.width * scale;
    double height = window.frame.size.height * scale;
    double longest = MAX(width, height);
    if (longest > kMaxLongEdge) {
        width *= kMaxLongEdge / longest;
        height *= kMaxLongEdge / longest;
    }
    config.width = (size_t)MAX(1.0, round(width));
    config.height = (size_t)MAX(1.0, round(height));
    config.showsCursor = NO;

    ClipyScreenShot *shot = [[ClipyScreenShot alloc] init];
    dispatch_semaphore_t captured = dispatch_semaphore_create(0);
    [SCScreenshotManager captureImageWithFilter:filter
                                  configuration:config
                              completionHandler:^(CGImageRef image, NSError *error) {
        (void)error;
        if (image) shot->image = CGImageRetain(image);
        dispatch_semaphore_signal(captured);
    }];
    if (dispatch_semaphore_wait(captured, Until(deadline)) != 0) {
        *reason = @"timeout";
        return nil;
    }
    if (!shot->image) {
        *reason = @"capture";
        return nil;
    }
    return shot;
}

// The recognised lines, top to bottom, or nil with `reason` set. Vision runs
// on a global queue so the deadline holds; a late request is cancelled.
// Language correction is off: it "corrects" unusual names into dictionary
// words, and names are what this is for.
static NSArray<NSString *> *ReadLines(CGImageRef image, CFAbsoluteTime deadline, NSString **reason) {
    VNRecognizeTextRequest *request = [[VNRecognizeTextRequest alloc] init];
    request.recognitionLevel = VNRequestTextRecognitionLevelAccurate;
    request.usesLanguageCorrection = NO;
    if (@available(macOS 13.0, *)) request.automaticallyDetectsLanguage = YES;
    VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithCGImage:image options:@{}];
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block BOOL ok = NO;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        @autoreleasepool {
            ok = [handler performRequests:@[request] error:nil];
        }
        dispatch_semaphore_signal(done);
    });
    if (dispatch_semaphore_wait(done, Until(deadline)) != 0) {
        [request cancel];
        *reason = @"timeout";
        return nil;
    }
    if (!ok) {
        *reason = @"recognize";
        return nil;
    }
    NSMutableArray<NSString *> *lines = [NSMutableArray array];
    for (VNRecognizedTextObservation *observation in request.results) {
        VNRecognizedText *best = [observation topCandidates:1].firstObject;
        if (best.string.length) [lines addObject:best.string];
    }
    return lines;
}

// People, organisations and places in `lines`, in reading order with
// repeats. Tagged line by line so a name never joins across two unrelated
// lines of a window.
static NSArray<NSString *> *NamesIn(NSArray<NSString *> *lines, CFAbsoluteTime deadline) {
    NSMutableArray<NSString *> *names = [NSMutableArray array];
    if (!lines.count) return names;
    NLLanguageRecognizer *recognizer = [[NLLanguageRecognizer alloc] init];
    [recognizer processString:[lines componentsJoinedByString:@"\n"]];
    NLLanguage language = recognizer.dominantLanguage;
    if (language && ![[NLTagger availableTagSchemesForUnit:NLTokenUnitWord language:language]
                        containsObject:NLTagSchemeNameType]) {
        language = nil;
    }
    NLTagger *tagger = [[NLTagger alloc] initWithTagSchemes:@[NLTagSchemeNameType]];
    NLTaggerOptions options = NLTaggerOmitWhitespace | NLTaggerOmitPunctuation | NLTaggerJoinNames;
    for (NSString *line in lines) {
        if (names.count >= kMaxRawNames || CFAbsoluteTimeGetCurrent() > deadline) break;
        tagger.string = line;
        NSRange whole = NSMakeRange(0, line.length);
        if (language) [tagger setLanguage:language range:whole];
        [tagger enumerateTagsInRange:whole
                                unit:NLTokenUnitWord
                              scheme:NLTagSchemeNameType
                             options:options
                          usingBlock:^(NLTag tag, NSRange range, BOOL *stop) {
            if ([tag isEqualToString:NLTagPersonalName] || [tag isEqualToString:NLTagOrganizationName] ||
                [tag isEqualToString:NLTagPlaceName]) {
                [names addObject:[line substringWithRange:range]];
                if (names.count >= kMaxRawNames) *stop = YES;
            }
        }];
    }
    return names;
}

API_AVAILABLE(macos(14.0))
static char *Run(pid_t exclude, CFAbsoluteTime started, CFAbsoluteTime deadline) {
    // Never prompt: Local takes already hold Screen Recording, and without
    // it there is nothing to read.
    if (!CGPreflightScreenCaptureAccess()) return Fail(@"permission");
    CGWindowID windowID = FrontmostForeignWindow(exclude);
    if (windowID == kCGNullWindowID) return Json(@{@"names": @[], @"lines": @0, @"window": @NO});
    NSString *reason = nil;
    ClipyScreenShot *shot = CaptureWindow(windowID, deadline, &reason);
    if (!shot) return Fail(reason ?: @"capture");
    NSArray<NSString *> *lines = ReadLines(shot->image, deadline, &reason);
    if (!lines) return Fail(reason ?: @"recognize");
    NSArray<NSString *> *names = NamesIn(lines, deadline);
    int ms = (int)((CFAbsoluteTimeGetCurrent() - started) * 1000);
    return Json(@{@"names": names, @"lines": @(lines.count), @"window": @YES, @"ms": @(ms)});
}

// Returns an owned JSON string, never NULL: {"names":[...],"lines":N,
// "window":bool,"ms":N} or {"error":"<reason>"}. Blocks the calling thread
// for at most about `timeout_seconds`. Free with `clipy_screen_names_free`.
char *clipy_screen_names(int exclude_pid, double timeout_seconds) {
    @autoreleasepool {
        CFAbsoluteTime started = CFAbsoluteTimeGetCurrent();
        CFAbsoluteTime deadline = started + MAX(0.05, timeout_seconds);
        if (@available(macOS 14.0, *)) {
            return Run((pid_t)exclude_pid, started, deadline);
        }
        return Fail(@"unsupported");
    }
}

void clipy_screen_names_free(char *value) { free(value); }
