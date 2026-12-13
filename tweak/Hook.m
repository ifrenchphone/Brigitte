// Brigitte — redirige une app patchée vers le bridge de son propriétaire — leo vza
// Chargée par MobileSubstrate dans les apps du filtre (Brigitte.plist). Ne fait rien si l'app n'a pas de patch
// activé dans Réglages ▸ Brigitte. Toute requête vers un hôte de l'app (api.twitter.com…) part vers
// http://iwayback.shop/brigitte/client/<id>/… avec le jeton du bridge ; l'app ne parle plus jamais à x.com.
#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#import <objc/message.h>
#import <objc/runtime.h>
#import <mach-o/dyld.h>
#include <execinfo.h>
#include <signal.h>
#include <fcntl.h>
#include <unistd.h>
#include <string.h>
#include <sys/sysctl.h>
#ifndef BR_VERSION
#define BR_VERSION "dev"
#endif

static NSString *gBase;   // http://iwayback.shop/brigitte/client/XXXXXXXX
static NSString *gToken;  // jeton du bridge, déjà encodé pour une URL
static NSSet *gHosts;     // hôtes à rediriger (fournis par le serveur)
static BOOL gRewriteIPs;  // Facebook 11.0 : son cache DNS interne remplace le nom d'hôte par l'IP (57.144.x.x…) -> on redirige aussi les IP publiques
static BOOL BRIsPublicIPv4(NSString *h) {
    NSArray *p = [h componentsSeparatedByString:@"."]; if (p.count != 4) return NO;
    for (NSString *x in p) { if (!x.length || x.length > 3 || [x rangeOfCharacterFromSet:[[NSCharacterSet decimalDigitCharacterSet] invertedSet]].location != NSNotFound) return NO; }
    int a = [p[0] intValue], b = [p[1] intValue];
    if (a == 10 || a == 127 || a == 0 || (a == 192 && b == 168) || (a == 172 && b >= 16 && b <= 31) || (a == 169 && b == 254)) return NO;
    return YES;
}

static void BRLog(NSString *m);
static NSURL *BRRewrite(NSURL *u) {
    if (!u || !gBase) return u;
    NSString *scheme = [[u scheme] lowercaseString];
    if (![scheme isEqualToString:@"http"] && ![scheme isEqualToString:@"https"]) return u;
    NSString *h = [[u host] lowercaseString];
    if (!h || !([gHosts containsObject:h] || (gRewriteIPs && BRIsPublicIPv4(h)))) return u;
    // chemin tel qu'il a été encodé par l'app (NSURL -path le décode)
    CFStringRef raw = CFURLCopyPath((__bridge CFURLRef)u);
    NSString *path = raw ? (__bridge_transfer NSString *)raw : @"/";
    if (!path.length) path = @"/";
    NSString *q = [u query];
    NSString *s = [NSString stringWithFormat:@"%@%@?%@token=%@", gBase, path, q.length ? [q stringByAppendingString:@"&"] : @"", gToken];
    NSURL *n = [NSURL URLWithString:s];
    return n ?: u;
}

static id (*o_initURL)(id, SEL, NSURL *, NSURLRequestCachePolicy, NSTimeInterval);
static id h_initURL(id self, SEL _cmd, NSURL *u, NSURLRequestCachePolicy p, NSTimeInterval t) { return o_initURL(self, _cmd, BRRewrite(u), p, t); }
static void (*o_setURL)(id, SEL, NSURL *);
static void h_setURL(id self, SEL _cmd, NSURL *u) { o_setURL(self, _cmd, BRRewrite(u)); }

static void BRSwap(Class c, SEL s, IMP n, IMP *o) {
    Method m = class_getInstanceMethod(c, s);
    if (!m) return;
    *o = method_setImplementation(m, n);
}

static NSString *BRLogPath(void) {
    static NSString *p; static dispatch_once_t o;
    dispatch_once(&o, ^{ p = [[NSSearchPathForDirectoriesInDomains(NSCachesDirectory, NSUserDomainMask, YES) lastObject] stringByAppendingPathComponent:@"brigitte.log"]; });
    return p;
}
static void BRLog(NSString *m) {
    static dispatch_queue_t q; static dispatch_once_t o;
    dispatch_once(&o, ^{ q = dispatch_queue_create("fr.leovza.brigitte.log", NULL); });
    NSString *line = [NSString stringWithFormat:@"%@ %@\n", [NSDate date], m];
    dispatch_async(q, ^{
        @autoreleasepool {
            NSString *f = BRLogPath();
            NSFileManager *fm = [NSFileManager defaultManager];
            unsigned long long sz = [[fm attributesOfItemAtPath:f error:nil] fileSize];
            if (sz > 600000) { // garde la fin du journal
                NSData *d = [NSData dataWithContentsOfFile:f];
                if (d.length > 300000) [[d subdataWithRange:NSMakeRange(d.length - 300000, 300000)] writeToFile:f atomically:YES];
                [[NSUserDefaults standardUserDefaults] setObject:@0 forKey:@"BRLogOffset"];
            }
            NSFileHandle *h = [NSFileHandle fileHandleForWritingAtPath:f];
            if (!h) { [fm createFileAtPath:f contents:nil attributes:nil]; h = [NSFileHandle fileHandleForWritingAtPath:f]; }
            [h seekToEndOfFile]; [h writeData:[line dataUsingEncoding:NSUTF8StringEncoding]]; [h closeFile];
        }
    });
}

// ---------- plantages (13 déc. 2026) ----------
// Exception Objective-C ou signal (SIGSEGV…) : pile d'appels écrite dans Library/Caches/brigitte-crash-<heure>.txt,
// puis le gestionnaire précédent (celui de Facebook) est appelé. Le fichier part au serveur au lancement suivant.
static char gCrashPath[1024];
static char gCrashHead[512];
static struct sigaction gOldSig[32];
static NSUncaughtExceptionHandler *gOldExc;
static void BRWriteStr(int fd, const char *s) { if (s) write(fd, s, strlen(s)); }
static volatile int gInCrash;
static void BRCrashSignal(int sig, siginfo_t *info, void *ctx) {
    if (gInCrash++) { signal(sig, SIG_DFL); raise(sig); return; } // deuxième signal pendant le premier : on laisse planter
    int fd = open(gCrashPath, O_CREAT | O_WRONLY | O_APPEND, 0644);
    if (fd >= 0) {
        char b[160]; const char *names[] = {"", "SIGHUP", "SIGINT", "SIGQUIT", "SIGILL", "SIGTRAP", "SIGABRT", "SIGEMT", "SIGFPE", "SIGKILL", "SIGBUS", "SIGSEGV", "SIGSYS"};
        BRWriteStr(fd, gCrashHead);
        BRWriteStr(fd, "signal "); BRWriteStr(fd, sig > 0 && sig <= 12 ? names[sig] : "?");
        // adresse fautive, en hexadécimal, sans printf (interdit dans un gestionnaire de signal)
        unsigned long a = info ? (unsigned long)info->si_addr : 0; int n = 0; char hx[20]; do { hx[n++] = "0123456789abcdef"[a & 15]; a >>= 4; } while (a && n < 16);
        b[0] = ' '; b[1] = '@'; b[2] = '0'; b[3] = 'x'; for (int i = 0; i < n; i++) b[4 + i] = hx[n - 1 - i]; b[4 + n] = '\n'; write(fd, b, 5 + n);
        void *st[96]; int c = backtrace(st, 96); backtrace_symbols_fd(st, c, fd);
        close(fd);
    }
    struct sigaction *o = (sig > 0 && sig < 32) ? &gOldSig[sig] : NULL;
    if (o && (o->sa_flags & SA_SIGINFO) && o->sa_sigaction) o->sa_sigaction(sig, info, ctx); // gestionnaire de l'app (rapport Facebook)
    else if (o && o->sa_handler != SIG_DFL && o->sa_handler != SIG_IGN && o->sa_handler) o->sa_handler(sig);
    signal(sig, SIG_DFL); raise(sig);
}
static void BRCrashException(NSException *e) {
    @try {
        NSString *t = [NSString stringWithFormat:@"%sexception %@ : %@\n%@\n", gCrashHead, e.name, e.reason, [[e callStackSymbols] componentsJoinedByString:@"\n"]];
        NSFileHandle *h = [NSFileHandle fileHandleForWritingAtPath:[NSString stringWithUTF8String:gCrashPath]];
        if (!h) { [t writeToFile:[NSString stringWithUTF8String:gCrashPath] atomically:NO encoding:NSUTF8StringEncoding error:nil]; }
        else { [h seekToEndOfFile]; [h writeData:[t dataUsingEncoding:NSUTF8StringEncoding]]; [h closeFile]; }
    } @catch (NSException *x) { }
    if (gOldExc) gOldExc(e);
}
static void BRInstallCrashHandlers(void) {
    NSString *dir = [NSSearchPathForDirectoriesInDomains(NSCachesDirectory, NSUserDomainMask, YES) lastObject];
    NSString *f = [dir stringByAppendingPathComponent:[NSString stringWithFormat:@"brigitte-crash-%.0f.txt", [[NSDate date] timeIntervalSince1970]]];
    strlcpy(gCrashPath, f.fileSystemRepresentation, sizeof gCrashPath);
    NSString *head = [NSString stringWithFormat:@"%@ · Brigitte %s · lancé %@\nimage principale %p (slide 0x%lx) · Brigitte.dylib chargé\n",
        [[NSBundle mainBundle] bundleIdentifier], BR_VERSION, [NSDate date], _dyld_get_image_header(0), (unsigned long)_dyld_get_image_vmaddr_slide(0)];
    strlcpy(gCrashHead, head.UTF8String ?: "", sizeof gCrashHead);
    gOldExc = NSGetUncaughtExceptionHandler();
    NSSetUncaughtExceptionHandler(&BRCrashException);
    int sigs[] = {SIGSEGV, SIGBUS, SIGILL, SIGFPE, SIGABRT, SIGTRAP};
    for (unsigned i = 0; i < sizeof sigs / sizeof *sigs; i++) {
        struct sigaction sa; memset(&sa, 0, sizeof sa); sa.sa_sigaction = BRCrashSignal; sa.sa_flags = SA_SIGINFO | SA_ONSTACK; sigemptyset(&sa.sa_mask);
        sigaction(sigs[i], &sa, &gOldSig[sigs[i]]);
    }
    BRLog(@"gestionnaires de plantage installés");
}

// ---------- envoi des journaux au bridge (13 déc. 2026) ----------
// Au lancement (après 10 s) et au retour au premier plan (au plus toutes les 5 min) : nouveau journal Brigitte,
// rapports de plantage, et rapports d'erreur de l'app (Facebook : Library/Caches/error.*, last_exception.*).
static void BRUploadLogs(NSString *reason) {
    if (!gBase || !gToken) return;
    static NSTimeInterval last = 0; static BOOL busy = NO;
    NSTimeInterval now = [NSDate timeIntervalSinceReferenceDate];
    if (busy || (![reason isEqualToString:@"lancement"] && now - last < 300)) return;
    busy = YES; last = now;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.5 * NSEC_PER_SEC)), dispatch_get_global_queue(DISPATCH_QUEUE_PRIORITY_LOW, 0), ^{ @autoreleasepool {
        NSUserDefaults *ud = [NSUserDefaults standardUserDefaults];
        NSFileManager *fm = [NSFileManager defaultManager];
        NSString *dir = [NSSearchPathForDirectoriesInDomains(NSCachesDirectory, NSUserDomainMask, YES) lastObject];
        // journal depuis le dernier envoi
        NSData *d = [NSData dataWithContentsOfFile:BRLogPath()];
        unsigned long long off = [[ud objectForKey:@"BRLogOffset"] unsignedLongLongValue];
        if (off > d.length) off = 0;
        if (d.length - off > 900000) off = d.length - 900000;
        NSString *log = d ? [[NSString alloc] initWithData:[d subdataWithRange:NSMakeRange((NSUInteger)off, d.length - (NSUInteger)off)] encoding:NSUTF8StringEncoding] : @"";
        // plantages
        NSMutableArray *crashes = [NSMutableArray array], *sent = [NSMutableArray array];
        for (NSString *f in [fm contentsOfDirectoryAtPath:dir error:nil]) {
            if (![f hasPrefix:@"brigitte-crash-"]) continue;
            NSString *full = [dir stringByAppendingPathComponent:f];
            if ([full isEqualToString:[NSString stringWithUTF8String:gCrashPath]]) continue; // celui de la session en cours
            NSString *t = [NSString stringWithContentsOfFile:full encoding:NSUTF8StringEncoding error:nil] ?: [[NSString alloc] initWithData:[NSData dataWithContentsOfFile:full] encoding:NSISOLatin1StringEncoding];
            if (t.length) [crashes addObject:@{@"name": f, @"text": t.length > 300000 ? [t substringToIndex:300000] : t}];
            [sent addObject:full];
        }
        // rapports d'erreur de l'app (modifiés depuis le dernier envoi)
        NSMutableDictionary *files = [NSMutableDictionary dictionary], *mt = [[ud objectForKey:@"BRAppErrMtimes"] mutableCopy] ?: [NSMutableDictionary dictionary];
        for (NSString *f in [fm contentsOfDirectoryAtPath:dir error:nil]) {
            if (!([f hasPrefix:@"error."] || [f hasPrefix:@"last_exception"] || [f hasPrefix:@"crash"])) continue;
            NSString *full = [dir stringByAppendingPathComponent:f];
            NSDate *m = [[fm attributesOfItemAtPath:full error:nil] fileModificationDate];
            if (!m || [[mt objectForKey:f] doubleValue] >= m.timeIntervalSince1970) continue;
            NSData *fd = [NSData dataWithContentsOfFile:full];
            if (!fd.length || fd.length > 400000) continue;
            NSString *t = [[NSString alloc] initWithData:fd encoding:NSUTF8StringEncoding] ?: [fd description];
            [files setObject:t forKey:f]; [mt setObject:@(m.timeIntervalSince1970) forKey:f];
        }
        char mach[64] = {0}; size_t ml = sizeof mach; sysctlbyname("hw.machine", mach, &ml, NULL, 0);
        NSDictionary *info = [[NSBundle mainBundle] infoDictionary];
        NSInteger launches = [ud integerForKey:@"BRLaunches"];
        NSDictionary *body = @{@"app": [[NSBundle mainBundle] bundleIdentifier] ?: @"?", @"appVersion": [info objectForKey:@"CFBundleShortVersionString"] ?: [info objectForKey:@"CFBundleVersion"] ?: @"?",
            @"tweak": @BR_VERSION, @"ios": [[UIDevice currentDevice] systemVersion] ?: @"?", @"model": [NSString stringWithUTF8String:mach],
            @"slide": [NSString stringWithFormat:@"0x%lx", (unsigned long)_dyld_get_image_vmaddr_slide(0)], @"launches": @(launches), @"reason": reason,
            @"log": log ?: @"", @"crashes": crashes, @"files": files};
        NSData *json = [NSJSONSerialization dataWithJSONObject:body options:0 error:nil];
        NSURL *u = [NSURL URLWithString:[NSString stringWithFormat:@"%@/_brlog?token=%@", gBase, gToken]];
        if (!json || !u) { busy = NO; return; }
        NSMutableURLRequest *r = [NSMutableURLRequest requestWithURL:u cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:60];
        [r setHTTPMethod:@"POST"]; [r setValue:@"application/json" forHTTPHeaderField:@"Content-Type"]; [r setHTTPBody:json];
        NSURLResponse *resp = nil; NSError *err = nil;
        [NSURLConnection sendSynchronousRequest:r returningResponse:&resp error:&err];
        NSInteger code = [resp isKindOfClass:[NSHTTPURLResponse class]] ? [(NSHTTPURLResponse *)resp statusCode] : 0;
        if (code == 200) {
            [ud setObject:@(d.length) forKey:@"BRLogOffset"]; [ud setObject:mt forKey:@"BRAppErrMtimes"]; [ud synchronize];
            for (NSString *f in sent) [fm removeItemAtPath:f error:nil];
            BRLog([NSString stringWithFormat:@"journaux envoyés (%@) : %lu plantage(s), %lu rapport(s) de l'app", reason, (unsigned long)crashes.count, (unsigned long)files.count]);
        } else BRLog([NSString stringWithFormat:@"envoi des journaux impossible (%@) : HTTP %ld %@", reason, (long)code, err.localizedDescription ?: @""]);
        busy = NO;
    } });
}
// ---- diagnostic (patch « debug ») : capture d'écran + arborescence de l'interface sur demande ----
// ssh : touch <conteneur>/Library/Caches/brigitte-shot -> brigitte-shot.png + brigitte-ui.txt (2 s plus tard)
static BOOL gDebug;
static void BRDumpView(UIView *v, int d, NSMutableString *o) {
    if (d > 40) return;
    NSString *txt = nil;
    if ([v isKindOfClass:[UILabel class]]) txt = ((UILabel *)v).text;
    else if ([v isKindOfClass:[UIButton class]]) txt = [(UIButton *)v titleForState:UIControlStateNormal];
    else if ([v isKindOfClass:[UITextField class]]) txt = ((UITextField *)v).text.length ? ((UITextField *)v).text : ((UITextField *)v).placeholder;
    else if ([v isKindOfClass:[UITextView class]]) txt = ((UITextView *)v).text;
    [o appendFormat:@"%*s%@ %@%@%@\n", d * 2, "", NSStringFromClass([v class]), NSStringFromCGRect(v.frame), v.hidden ? @" HIDDEN" : @"", txt.length ? [NSString stringWithFormat:@" «%@»", [txt substringToIndex:MIN(txt.length, (NSUInteger)80)]] : @""];
    for (UIView *s in v.subviews) BRDumpView(s, d + 1, o);
}
static void BRDumpVC(UIViewController *c, int d, NSMutableString *o) {
    if (!c || d > 20) return;
    [o appendFormat:@"%*s%@ «%@»%@\n", d * 2, "", NSStringFromClass([c class]), c.title ?: @"", c.isViewLoaded && c.view.window ? @" (visible)" : @""];
    for (UIViewController *x in c.childViewControllers) BRDumpVC(x, d + 1, o);
    if (c.presentedViewController && c.presentedViewController.presentingViewController == c) { [o appendFormat:@"%*s-> présenté :\n", d * 2, ""]; BRDumpVC(c.presentedViewController, d + 1, o); }
}
static void BRShot(void) {
    NSString *dir = [NSSearchPathForDirectoriesInDomains(NSCachesDirectory, NSUserDomainMask, YES) lastObject];
    UIWindow *w = [UIApplication sharedApplication].keyWindow ?: [[UIApplication sharedApplication].windows lastObject];
    NSMutableString *o = [NSMutableString stringWithFormat:@"%@ · fenêtres %lu\n== contrôleurs\n", [NSDate date], (unsigned long)[UIApplication sharedApplication].windows.count];
    BRDumpVC(w.rootViewController, 0, o);
    [o appendString:@"== vues\n"];
    for (UIWindow *x in [UIApplication sharedApplication].windows) BRDumpView(x, 0, o);
    [o writeToFile:[dir stringByAppendingPathComponent:@"brigitte-ui.txt"] atomically:YES encoding:NSUTF8StringEncoding error:NULL];
    if (w) {
        UIGraphicsBeginImageContextWithOptions(w.bounds.size, YES, 0);
        for (UIWindow *x in [UIApplication sharedApplication].windows) if (!x.hidden) [x.layer renderInContext:UIGraphicsGetCurrentContext()];
        UIImage *img = UIGraphicsGetImageFromCurrentImageContext(); UIGraphicsEndImageContext();
        [UIImagePNGRepresentation(img) writeToFile:[dir stringByAppendingPathComponent:@"brigitte-shot.png"] atomically:YES];
    }
    BRLog(@"diagnostic : capture + interface écrites");
}
// commandes de test (fichier Library/Caches/brigitte-cmd) : « select N » (ligne N du plus grand tableau visible), « back »
static UITableView *BRBiggestTable(UIView *v) {
    UITableView *best = nil;
    if ([v isKindOfClass:[UITableView class]] && !v.hidden && v.window) best = (UITableView *)v;
    for (UIView *s in v.subviews) { UITableView *t = BRBiggestTable(s); if (t && (!best || t.bounds.size.height * t.bounds.size.width > best.bounds.size.height * best.bounds.size.width)) best = t; }
    return best;
}
static UINavigationController *BRVisibleNav(UIViewController *c) {
    if (!c) return nil;
    if (c.presentedViewController) { UINavigationController *n = BRVisibleNav(c.presentedViewController); if (n) return n; }
    for (UIViewController *x in c.childViewControllers) if (x.isViewLoaded && x.view.window) { UINavigationController *n = BRVisibleNav(x); if (n) return n; }
    return [c isKindOfClass:[UINavigationController class]] ? (UINavigationController *)c : nil;
}
static id BRFindView(UIView *v, BOOL (^ok)(UIView *)) { if (!v.hidden && ok(v)) return v; for (UIView *s in v.subviews) { id r = BRFindView(s, ok); if (r) return r; } return nil; }
static void BRCommand(NSString *cmd) {
    UIWindow *w = [UIApplication sharedApplication].keyWindow;
    NSArray *a = [[cmd stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]] componentsSeparatedByString:@" "];
    if ([a[0] isEqualToString:@"select"] && a.count > 1) {
        UITableView *t = BRBiggestTable(w); NSInteger row = [a[1] integerValue], sec = a.count > 2 ? [a[2] integerValue] : 0;
        if (!t || sec >= [t numberOfSections] || row >= [t numberOfRowsInSection:sec]) { BRLog([NSString stringWithFormat:@"commande %@ : pas de ligne", cmd]); return; }
        NSIndexPath *ip = [NSIndexPath indexPathForRow:row inSection:sec];
        [t selectRowAtIndexPath:ip animated:NO scrollPosition:UITableViewScrollPositionNone];
        if ([t.delegate respondsToSelector:@selector(tableView:didSelectRowAtIndexPath:)]) [t.delegate tableView:t didSelectRowAtIndexPath:ip];
        BRLog([NSString stringWithFormat:@"commande %@ : %@ ligne %ld", cmd, NSStringFromClass([t.delegate class]), (long)row]);
    } else if ([a[0] isEqualToString:@"send"] && a.count > 1) {
        NSString *txt = [[a subarrayWithRange:NSMakeRange(1, a.count - 1)] componentsJoinedByString:@" "];
        UITextView *tv = BRFindView(w, ^BOOL(UIView *v) { return [v isKindOfClass:[UITextView class]] && ((UITextView *)v).editable && v.window; });
        if (!tv) { BRLog(@"commande send : pas de champ"); return; }
        [tv becomeFirstResponder]; tv.text = txt;
        if ([tv.delegate respondsToSelector:@selector(textViewDidChange:)]) [tv.delegate textViewDidChange:tv];
        [[NSNotificationCenter defaultCenter] postNotificationName:UITextViewTextDidChangeNotification object:tv];
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.5 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
            UIButton *b = BRFindView(w, ^BOOL(UIView *v) { if (![v isKindOfClass:[UIButton class]]) return NO; NSString *t = [(UIButton *)v titleForState:UIControlStateNormal]; return [t isEqualToString:@"Envoyer"] || [t isEqualToString:@"Send"]; });
            BRLog([NSString stringWithFormat:@"commande send : champ %@, bouton %@ (actif %d)", NSStringFromClass([tv class]), b ? @"ok" : @"absent", b.enabled]);
            [b sendActionsForControlEvents:UIControlEventTouchUpInside];
        });
    } else if ([a[0] isEqualToString:@"back"]) {
        UINavigationController *n = BRVisibleNav(w.rootViewController); [n popViewControllerAnimated:YES];
        BRLog([NSString stringWithFormat:@"commande back : %@", NSStringFromClass([n class])]);
    }
}
static void BRDebugWatch(void) {
    NSString *flag = [[NSSearchPathForDirectoriesInDomains(NSCachesDirectory, NSUserDomainMask, YES) lastObject] stringByAppendingPathComponent:@"brigitte-shot"];
    dispatch_source_t t = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
    dispatch_source_set_timer(t, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC), 2 * NSEC_PER_SEC, NSEC_PER_SEC / 2);
    NSString *cmdf = [[flag stringByDeletingLastPathComponent] stringByAppendingPathComponent:@"brigitte-cmd"];
    dispatch_source_set_event_handler(t, ^{
        NSString *c = [NSString stringWithContentsOfFile:cmdf encoding:NSUTF8StringEncoding error:NULL];
        if (c.length) { [[NSFileManager defaultManager] removeItemAtPath:cmdf error:NULL]; @try { BRCommand(c); } @catch (NSException *e) { BRLog([NSString stringWithFormat:@"commande : %@", e.reason]); } }
        if ([[NSFileManager defaultManager] fileExistsAtPath:flag]) { [[NSFileManager defaultManager] removeItemAtPath:flag error:NULL]; @try { BRShot(); } @catch (NSException *e) { BRLog([NSString stringWithFormat:@"diagnostic : %@", e.reason]); } } });
    dispatch_resume(t);
    static dispatch_source_t keep; keep = t;
}
static void BRWatchApp(void) {
    NSNotificationCenter *nc = [NSNotificationCenter defaultCenter];
    NSUserDefaults *ud = [NSUserDefaults standardUserDefaults];
    [ud setInteger:[ud integerForKey:@"BRLaunches"] + 1 forKey:@"BRLaunches"];
    [nc addObserverForName:UIApplicationDidFinishLaunchingNotification object:nil queue:nil usingBlock:^(NSNotification *n) {
        BRLog(@"app lancée");
        if (gDebug) BRDebugWatch();
        // après les gestionnaires de l'app, pour passer en premier et les appeler ensuite
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(3 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{ BRInstallCrashHandlers(); });
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(10 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{ BRUploadLogs(@"lancement"); });
    }];
    [nc addObserverForName:UIApplicationDidBecomeActiveNotification object:nil queue:nil usingBlock:^(NSNotification *n) { BRLog(@"premier plan"); BRUploadLogs(@"premier plan"); }];
    [nc addObserverForName:UIApplicationDidEnterBackgroundNotification object:nil queue:nil usingBlock:^(NSNotification *n) { BRLog(@"arrière-plan"); }];
    [nc addObserverForName:UIApplicationDidReceiveMemoryWarningNotification object:nil queue:nil usingBlock:^(NSNotification *n) { BRLog(@"AVERTISSEMENT MÉMOIRE"); }];
    [nc addObserverForName:UIApplicationWillTerminateNotification object:nil queue:nil usingBlock:^(NSNotification *n) { BRLog(@"app fermée"); }];
}

static void BRBlockMQTT(void) {
    for (NSString *cn in @[@"FBMQTTClientManager", @"FBMQTTClient"]) {
        Class c = NSClassFromString(cn); if (!c) continue;
        SEL set = @selector(setMqttHostName:), get = NSSelectorFromString(@"mqttHostName");
        Method ms = class_getInstanceMethod(c, set);
        if (ms) { IMP o = method_getImplementation(ms); method_setImplementation(ms, imp_implementationWithBlock(^(id me, NSString *h) { ((void (*)(id, SEL, NSString *))o)(me, set, @"127.0.0.1"); })); }
        Method mg = class_getInstanceMethod(c, get);
        if (mg) method_setImplementation(mg, imp_implementationWithBlock(^NSString *(id me) { return @"127.0.0.1"; }));
        BRLog([NSString stringWithFormat:@"MQTT %@ -> 127.0.0.1 (set:%d get:%d)", cn, ms != NULL, mg != NULL]);
    }
}
#import <mach-o/dyld.h>
// ---- Facebook 11.0 : connexion automatique (le bridge accepte tout) + blocage du « jeton invalide » ----
static void BRFacebook(BOOL autoLogin) {
    // 1. Écran de connexion : on remplit et on valide comme un utilisateur (le bridge accepte tout).
    Class cv = NSClassFromString(@"FBAuthenticationContentView");
    Method ml = (autoLogin && cv) ? class_getInstanceMethod(cv, @selector(layoutSubviews)) : NULL;
    if (ml) {
        IMP o = method_getImplementation(ml);
        method_setImplementation(ml, imp_implementationWithBlock(^(UIView *me) {
            ((void (*)(id, SEL))o)(me, @selector(layoutSubviews));
            static NSTimeInterval last = 0;
            if (!me.window || [NSDate timeIntervalSinceReferenceDate] - last < 8) return;
            last = [NSDate timeIntervalSinceReferenceDate];
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.2 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
                Ivar iu = class_getInstanceVariable(cv, "_usernameField"), ip = class_getInstanceVariable(cv, "_passwordField"), ib = class_getInstanceVariable(cv, "_loginButton");
                UITextField *u = iu ? object_getIvar(me, iu) : nil, *pw = ip ? object_getIvar(me, ip) : nil; UIButton *b = ib ? object_getIvar(me, ib) : nil;
                if (!u || !pw || !me.window || u.hidden) { BRLog(@"auto-login : champs absents"); return; }
                if (!u.text.length) u.text = @"brigitte@bridge.local";
                pw.text = @"brigitte";
                SEL act = NSSelectorFromString(@"_loginButtonAction:");
                if ([me respondsToSelector:act]) { BRLog(@"auto-login : envoi"); ((void (*)(id, SEL, id))objc_msgSend)(me, act, b); }
            });
        }));
    }
    // 2. Notification « jeton invalide » : journalisée (cause + pile) puis bloquée, l'app ne se déconnecte plus.
    Method mp = class_getInstanceMethod([NSNotificationCenter class], @selector(postNotificationName:object:userInfo:));
    if (mp) {
        IMP o = method_getImplementation(mp);
        method_setImplementation(mp, imp_implementationWithBlock(^(NSNotificationCenter *me, NSString *name, id obj, NSDictionary *info) {
            if ([name isEqualToString:@"FBInvalidAccessTokenErrorNotification"]) {
                BRLog([NSString stringWithFormat:@"JETON INVALIDE bloqué · base %p · info %@ · objet %@\n%@", _dyld_get_image_header(0), info, obj, [[NSThread callStackSymbols] componentsJoinedByString:@"\n"]]);
                return;
            }
            ((void (*)(id, SEL, NSString *, id, NSDictionary *))o)(me, @selector(postNotificationName:object:userInfo:), name, obj, info);
        }));
    }
    // 3. Filet : réécriture au moment de l'envoi (l'URL peut être fixée après nos hooks par le cache DNS de l'app)
    Method mc = class_getInstanceMethod([NSURLConnection class], @selector(initWithRequest:delegate:startImmediately:));
    if (mc) {
        IMP o = method_getImplementation(mc);
        method_setImplementation(mc, imp_implementationWithBlock(^id(id me, NSURLRequest *r, id d, BOOL st) {
            NSURL *u = r.URL, *nu = BRRewrite(u);
            if (nu != u) { NSMutableURLRequest *m = [r mutableCopy]; o_setURL ? o_setURL(m, @selector(setURL:), nu) : [m setURL:nu]; r = m; }
            // Le cache DNS de l'app ajoute « Host: graph.facebook.com » : derrière Cloudflare, la requête serait refusée (Erreur réseau).
            // Toute requête vers le bridge part avec l'hôte du bridge.
            NSString *hh = [r valueForHTTPHeaderField:@"Host"];
            if (hh.length && gBase && [[r.URL absoluteString] hasPrefix:gBase] && [hh caseInsensitiveCompare:r.URL.host] != NSOrderedSame) {
                NSMutableURLRequest *m = [r mutableCopy]; [m setValue:nil forHTTPHeaderField:@"Host"]; r = m;
            }
            return ((id (*)(id, SEL, NSURLRequest *, id, BOOL))o)(me, @selector(initWithRequest:delegate:startImmediately:), r, d, st);
        }));
    }
    // 4. Retour au premier plan : actualise le fil (comme « tirer pour actualiser »), au plus toutes les 20 s
    Class sv = NSClassFromString(@"FBStoryStreamViewController"), fv = NSClassFromString(@"FBFeedViewController");
    SEL act = NSSelectorFromString(@"_applicationDidBecomeActive:"), head = NSSelectorFromString(@"loadHeadWithPullToRefreshVisible:");
    Method ma = sv ? class_getInstanceMethod(sv, act) : NULL;
    if (ma && fv) {
        IMP o = method_getImplementation(ma);
        method_setImplementation(ma, imp_implementationWithBlock(^(UIViewController *me, NSNotification *n) {
            ((void (*)(id, SEL, id))o)(me, act, n);
            static NSTimeInterval last = 0;
            if (![me isKindOfClass:fv] || ![me isViewLoaded] || !me.view.window || ![me respondsToSelector:head]) return;
            if ([NSDate timeIntervalSinceReferenceDate] - last < 20) return;
            last = [NSDate timeIntervalSinceReferenceDate];
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.4 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{ ((void (*)(id, SEL, BOOL))objc_msgSend)(me, head, YES); });
        }));
    }
    BRLog(@"Facebook : connexion automatique, IP et MQTT redirigés");
}
// ---- Messenger 6.x (13 déc. 2026) : messages envoyés en HTTP (Graph API, relayés par Brigitte) au lieu de MQTT ----
static NSString *gAccount; // identifiant Facebook du compte du bridge (clé « account » du patch)
static id BRFakeSession(void) {
    if (!gAccount.length) return nil;
    Class sc = NSClassFromString(@"FBAPISession"); if (!sc) return nil;
    SEL i = NSSelectorFromString(@"initWithLoginUUID:accessToken:loggedInUserFBID:actingAccessToken:actingUserFBID:");
    return ((id (*)(id, SEL, id, id, id, id, id))objc_msgSend)([sc alloc], i, @"brigitte-login", @"BRIGITTE.FB.LOCAL", gAccount, nil, nil);
}
// Messenger 2.x (2013, interface iOS 6) : la session est créée par la méthode de connexion de l'app elle-même
// (-[FBAPISessionStore completedLoginWithAccessToken:…]) à la première question « connecté ? » ; MQTT jamais démarré.
// traces de diagnostic (patch « debug ») : appels de méthodes à un argument objet (ou sans argument)
static void BRTrace1(NSString *cn, NSString *sn) {
    Class c = NSClassFromString(cn); SEL sel = NSSelectorFromString(sn); Method m = c ? class_getInstanceMethod(c, sel) : NULL; if (!m) return;
    IMP o = method_getImplementation(m); NSString *tag = [NSString stringWithFormat:@"%@ %@", cn, sn];
    if ([sn hasSuffix:@":"]) method_setImplementation(m, imp_implementationWithBlock(^(id me, id a) { BRLog([NSString stringWithFormat:@"trace %@ %@", tag, [[a description] substringToIndex:MIN([[a description] length], (NSUInteger)400)]]); ((void (*)(id, SEL, id))o)(me, sel, a); }));
    else method_setImplementation(m, imp_implementationWithBlock(^(id me) { BRLog([NSString stringWithFormat:@"trace %@", tag]); ((void (*)(id, SEL))o)(me, sel); }));
}
static void BRTraceMessenger2(void) {
    for (NSString *x in @[@"didSucceed", @"didFailWithError:", @"didPrefetchMessages", @"couldNotPrefetchMessages:", @"fetchFull", @"fetchDelta"]) BRTrace1(@"ThreadsFetcher", x);
    Class u = NSClassFromString(@"ThreadJSONUpdater"); SEL us = NSSelectorFromString(@"updateThreadWithJSON:messagesJSON:actionsJSON:objectProfilesJSON:maxMessages:syncActionId:viewerFBID:mailboxType:");
    Method mu = u ? class_getInstanceMethod(u, us) : NULL;
    if (mu) { IMP o = method_getImplementation(mu); method_setImplementation(mu, imp_implementationWithBlock(^id(id me, id j, id mj, id aj, id oj, int mx, long long *sid, id vid, unsigned mt) {
        id r = nil; @try { r = ((id (*)(id, SEL, id, id, id, id, int, long long *, id, unsigned))o)(me, us, j, mj, aj, oj, mx, sid, vid, mt); }
        @catch (NSException *e) { BRLog([NSString stringWithFormat:@"trace updateThread EXCEPTION %@ %@", e.name, e.reason]); @throw; }
        BRLog([NSString stringWithFormat:@"trace updateThread %@ viewer=%@ -> %@", [j isKindOfClass:[NSDictionary class]] ? [j objectForKey:@"thread_id"] : j, vid, r ? NSStringFromClass([r class]) : @"nil"]);
        return r; })); }
    Class f = NSClassFromString(@"FetchThreadsMethod"); SEL hs = NSSelectorFromString(@"handleFqlResult:users:threadJSONUpdater:muteUntil:inboxUnseenCount:syncActionId:viewerFBID:mailboxType:");
    Method mf = f ? class_getClassMethod(f, hs) : NULL;
    if (mf) { IMP o = method_getImplementation(mf); method_setImplementation(mf, imp_implementationWithBlock(^(id me, id res, id users, id upd, int *mu2, int *unseen, long long *sid, id vid, unsigned mt) {
        BRLog([NSString stringWithFormat:@"trace handleFqlResult %@ viewer=%@ users=%@", NSStringFromClass([res class]), vid, NSStringFromClass([users class])]);
        ((void (*)(id, SEL, id, id, id, int *, int *, long long *, id, unsigned))o)(me, hs, res, users, upd, mu2, unseen, sid, vid, mt); })); }
}
// ---- Messenger 2 : réception en direct (13 déc. 2026) ----
// Boucle d'attente sur <bridge>/_brpoll (requêtes VoIP : iOS garde la connexion et réveille l'app en arrière-plan).
// App ouverte : liste + discussion affichée rechargées. Arrière-plan : notification locale (nom : texte) + pastille.
static __weak UIViewController *gInboxVC, *gMessagesVC;
static void BRDeliver(NSArray *events) {
    UIApplication *app = [UIApplication sharedApplication];
    if (app.applicationState == UIApplicationStateActive) {
        SEL ri = NSSelectorFromString(@"refreshInboxAndForcePrefetch:"), ft = NSSelectorFromString(@"fetchThreadShowNetworkIndicator:");
        UIViewController *ib = gInboxVC, *mv = gMessagesVC;
        if ([ib respondsToSelector:ri]) ((void (*)(id, SEL, BOOL))objc_msgSend)(ib, ri, YES);
        if (mv.isViewLoaded && mv.view.window && [mv respondsToSelector:ft]) ((void (*)(id, SEL, BOOL))objc_msgSend)(mv, ft, NO);
        BRLog([NSString stringWithFormat:@"direct : %lu message(s), app ouverte (liste %d, discussion %d)", (unsigned long)events.count, ib != nil, mv.view.window != nil]);
        return;
    }
    for (NSDictionary *e in events) {
        if (![e isKindOfClass:[NSDictionary class]] || [e[@"silent"] boolValue]) continue; // nos propres envois : pas de notification
        NSString *name = [e[@"name"] isKindOfClass:[NSString class]] ? e[@"name"] : @"Messenger";
        NSString *text = [e[@"text"] isKindOfClass:[NSString class]] && [e[@"text"] length] ? e[@"text"] : @"Nouveau message";
        UILocalNotification *n = [UILocalNotification new];
        n.alertBody = [NSString stringWithFormat:@"%@ : %@", name, text];
        n.soundName = UILocalNotificationDefaultSoundName;
        n.applicationIconBadgeNumber = app.applicationIconBadgeNumber + 1;
        if ([e[@"thread_id"] isKindOfClass:[NSString class]]) n.userInfo = @{ @"brigitte_thread": e[@"thread_id"] };
        [app presentLocalNotificationNow:n];
    }
    // arrière-plan : la liste sera rechargée au retour dans l'app (UIApplicationDidBecomeActiveNotification)
    BRLog([NSString stringWithFormat:@"direct : %lu événement(s) en arrière-plan", (unsigned long)events.count]);
}
static void BRPollLoop(void) {
    static BOOL started; if (started || !gBase) return; started = YES;
    dispatch_async(dispatch_get_global_queue(DISPATCH_QUEUE_PRIORITY_DEFAULT, 0), ^{
        long long since = 0; int fails = 0;
        while (1) { @autoreleasepool {
            NSString *u = [NSString stringWithFormat:@"%@/_brpoll?since=%lld&wait=25%@", gBase, since, gToken.length ? [@"&token=" stringByAppendingString:gToken] : @""];
            NSMutableURLRequest *r = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:u] cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:45];
            r.networkServiceType = NSURLNetworkServiceTypeVoIP;
            NSHTTPURLResponse *resp = nil; NSError *err = nil;
            NSData *d = [NSURLConnection sendSynchronousRequest:r returningResponse:&resp error:&err];
            NSDictionary *j = d && resp.statusCode == 200 ? [NSJSONSerialization JSONObjectWithData:d options:0 error:NULL] : nil;
            if (![j isKindOfClass:[NSDictionary class]]) { if (++fails % 10 == 1) BRLog([NSString stringWithFormat:@"direct : attente impossible (%ld %@)", (long)resp.statusCode, err.localizedDescription ?: @""]); sleep(fails < 5 ? 3 : 15); continue; }
            fails = 0;
            long long ns = [j[@"seq"] longLongValue]; NSArray *ev = j[@"events"];
            if (since && [ev isKindOfClass:[NSArray class]] && ev.count) {
                __block UIBackgroundTaskIdentifier bt = [[UIApplication sharedApplication] beginBackgroundTaskWithExpirationHandler:^{ [[UIApplication sharedApplication] endBackgroundTask:bt]; }];
                dispatch_async(dispatch_get_main_queue(), ^{ BRDeliver(ev); [[UIApplication sharedApplication] endBackgroundTask:bt]; });
            }
            if (ns) since = ns;
        } }
    });
    // garde la boucle vivante en arrière-plan (app VoIP : réveil au moins toutes les 10 min)
    [[UIApplication sharedApplication] setKeepAliveTimeout:600 handler:^{ BRLog(@"direct : réveil VoIP"); }];
    BRLog(@"direct : écoute du bridge lancée");
}
static void BRMessengerLive(void) {
    Class ib = NSClassFromString(@"FBMInboxViewController"), mv = NSClassFromString(@"MessagesViewController");
    Method mi = ib ? class_getInstanceMethod(ib, @selector(viewDidLoad)) : NULL;
    if (mi) { IMP o = method_getImplementation(mi); method_setImplementation(mi, imp_implementationWithBlock(^(UIViewController *me) { gInboxVC = me; ((void (*)(id, SEL))o)(me, @selector(viewDidLoad)); })); }
    Method ma = mv ? class_getInstanceMethod(mv, @selector(viewDidAppear:)) : NULL;
    if (ma) { IMP o = method_getImplementation(ma); method_setImplementation(ma, imp_implementationWithBlock(^(UIViewController *me, BOOL an) { gMessagesVC = me; ((void (*)(id, SEL, BOOL))o)(me, @selector(viewDidAppear:), an); })); }
    [[NSNotificationCenter defaultCenter] addObserverForName:UIApplicationDidBecomeActiveNotification object:nil queue:nil usingBlock:^(NSNotification *n) {
        [UIApplication sharedApplication].applicationIconBadgeNumber = 0;
        BRPollLoop();
        UIViewController *x = gInboxVC; SEL ri = NSSelectorFromString(@"refreshInboxAndForcePrefetch:");
        if ([x respondsToSelector:ri]) ((void (*)(id, SEL, BOOL))objc_msgSend)(x, ri, NO); // retour dans l'app : liste à jour
    }];
}
static void BRMessenger2(Class st) {
    SEL cl = NSSelectorFromString(@"completedLoginWithAccessToken:loggedInUserFBID:httpCookies:machineID:actingViewerInfo:");
    void (^ensure)(id) = ^(id store) {
        static BOOL done; if (done || !gAccount.length || ![store respondsToSelector:cl]) return; done = YES;
        BRLog([NSString stringWithFormat:@"Messenger 2 : session créée pour %@", gAccount]);
        Class tc = NSClassFromString(@"FBAccessToken"); SEL ti = NSSelectorFromString(@"initWithToken:expirationDate:");
        id tok = tc ? ((id (*)(id, SEL, id, id))objc_msgSend)([tc alloc], ti, @"BRIGITTE.FB.LOCAL", [NSDate distantFuture]) : @"BRIGITTE.FB.LOCAL";
        ((void (*)(id, SEL, id, id, id, id, id))objc_msgSend)(store, cl, tok, gAccount, @[], @"brigitte-bridge", nil);
    };
    SEL s1 = NSSelectorFromString(@"userIsLoggedIn:"), s2 = NSSelectorFromString(@"hasFacebookCredentials");
    Method m1 = class_getInstanceMethod(st, s1), m2 = class_getInstanceMethod(st, s2);
    if (m1) { IMP o = method_getImplementation(m1); method_setImplementation(m1, imp_implementationWithBlock(^BOOL(id me, NSError **err) { BOOL r = ((BOOL (*)(id, SEL, NSError **))o)(me, s1, err); if (!r) { ensure(me); r = ((BOOL (*)(id, SEL, NSError **))o)(me, s1, err); } return r; })); }
    if (m2) { IMP o = method_getImplementation(m2); method_setImplementation(m2, imp_implementationWithBlock(^BOOL(id me) { BOOL r = ((BOOL (*)(id, SEL))o)(me, s2); if (!r) { ensure(me); r = ((BOOL (*)(id, SEL))o)(me, s2); } return r; })); }
    // la session doit exister avant que l'app ne choisisse l'écran : création à l'init du store et à toute lecture
    SEL si = NSSelectorFromString(@"initWithAppSecret:sessionKeychain:machineIDKeychain:isVOIPApp:cookieStorage:defaults:");
    Method mi = class_getInstanceMethod(st, si);
    if (mi) { IMP o = method_getImplementation(mi); method_setImplementation(mi, imp_implementationWithBlock(^id(id me, id a, id b, id c, BOOL d, id e, id f) {
        id r = ((id (*)(id, SEL, id, id, id, BOOL, id, id))o)(me, si, a, b, c, d, e, f);
        SEL fb = NSSelectorFromString(@"loggedInUserFBID"); NSString *cur = r && [r respondsToSelector:fb] ? ((id (*)(id, SEL))objc_msgSend)(r, fb) : nil;
        if (r && !cur.length) ensure(r);
        return r; })); }
    for (NSString *gn in @[@"loggedInUserFBID", @"accessToken"]) {
        SEL g = NSSelectorFromString(gn); Method mg = class_getInstanceMethod(st, g); if (!mg) continue;
        IMP o = method_getImplementation(mg);
        method_setImplementation(mg, imp_implementationWithBlock(^id(id me) { id r = ((id (*)(id, SEL))o)(me, g); if (!r) { ensure(me); r = ((id (*)(id, SEL))o)(me, g); } return r; }));
    }
    // identifiants du bridge pour le gestionnaire d'authentification : l'app suit alors son chemin normal
    // (_logUserInIfLoggedOutAndKeychainCredentialsAvailable -> _refetchCredentials… -> état de l'utilisateur -> interface connectée)
    Class am = NSClassFromString(@"FBAuthenticationManagerImpl");
    SEL hfc = NSSelectorFromString(@"hasFacebookCredentials"), fc = NSSelectorFromString(@"facebookCredentials");
    Method mh = am ? class_getInstanceMethod(am, hfc) : NULL, mf = am ? class_getInstanceMethod(am, fc) : NULL;
    if (mh && gAccount.length) { IMP o = method_getImplementation(mh); method_setImplementation(mh, imp_implementationWithBlock(^BOOL(id me) { return ((BOOL (*)(id, SEL))o)(me, hfc) || YES; })); }
    if (mf && gAccount.length) { IMP o = method_getImplementation(mf); method_setImplementation(mf, imp_implementationWithBlock(^id(id me) {
        id r = ((id (*)(id, SEL))o)(me, fc); SEL uid = NSSelectorFromString(@"userID");
        if (r && [r respondsToSelector:uid] && [((id (*)(id, SEL))objc_msgSend)(r, uid) length]) return r;
        Class cc = NSClassFromString(@"FBFacebookCredentials"); SEL mk = NSSelectorFromString(@"credentialsWithUserID:accessToken:");
        return cc ? ((id (*)(id, SEL, id, id))objc_msgSend)(cc, mk, gAccount, @"BRIGITTE.FB.LOCAL") : nil; })); }
    // écran de connexion affiché quand même : on relance le chemin normal de connexion
    Class as = NSClassFromString(@"FBMAppSession"); SEL lo = NSSelectorFromString(@"presentLoggedOutUI"), rl = NSSelectorFromString(@"_logUserInIfLoggedOutAndKeychainCredentialsAvailable");
    Method mlo = as ? class_getInstanceMethod(as, lo) : NULL;
    if (mlo && gAccount.length) { IMP o = method_getImplementation(mlo); method_setImplementation(mlo, imp_implementationWithBlock(^(id me) {
        ((void (*)(id, SEL))o)(me, lo);
        if ([me respondsToSelector:rl]) dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.3 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{ BRLog(@"Messenger 2 : connexion avec les identifiants du bridge"); ((void (*)(id, SEL))objc_msgSend)(me, rl); }); })); }
    // identité de l'utilisateur dans chaque requête (viewerFBID) : sans elle les discussions sont créées sans propriétaire
    // et la liste reste vide. Sur un iPhone neuf (trousseau vide) elle doit venir du bridge.
    SEL mvc = NSSelectorFromString(@"mailboxViewerCredentials"); Method mm2 = am ? class_getInstanceMethod(am, mvc) : NULL;
    if (mm2 && gAccount.length) { IMP o = method_getImplementation(mm2); method_setImplementation(mm2, imp_implementationWithBlock(^id(id me) {
        id r = ((id (*)(id, SEL))o)(me, mvc); SEL uid = NSSelectorFromString(@"userID");
        NSString *u = r && [r respondsToSelector:uid] ? ((id (*)(id, SEL))objc_msgSend)(r, uid) : nil;
        if (u.length) return r;
        Class cc = NSClassFromString(@"FBFacebookCredentials"); SEL mk = NSSelectorFromString(@"credentialsWithUserID:accessToken:");
        return cc ? ((id (*)(id, SEL, id, id))objc_msgSend)(cc, mk, gAccount, @"BRIGITTE.FB.LOCAL") : r; })); }
    BRLog([NSString stringWithFormat:@"Messenger 2 : identifiants (%d%d%d)", mh != NULL, mf != NULL, mm2 != NULL]);
    // écrans de bienvenue (premier lancement) : jamais présentés
    Class rvc = NSClassFromString(@"FBMRootViewController"); SEL pn = NSSelectorFromString(@"presentNuxIfNeeded");
    Method mpn = rvc ? class_getInstanceMethod(rvc, pn) : NULL;
    if (mpn) method_setImplementation(mpn, imp_implementationWithBlock(^(id me) { }));
    Class mc = NSClassFromString(@"FBMQTTClient"); Method ms = mc ? class_getInstanceMethod(mc, @selector(start)) : NULL;
    if (ms) method_setImplementation(ms, imp_implementationWithBlock(^(id me) { BRLog(@"Messenger 2 : MQTT non démarré"); }));
    // sans fil MQTT, -stop (appelé par le délai de connexion) écrit dans une file inexistante -> SIGSEGV : neutralisé aussi
    Method mstop = mc ? class_getInstanceMethod(mc, @selector(stop)) : NULL;
    if (mstop) method_setImplementation(mstop, imp_implementationWithBlock(^(id me) { }));
    Class mm = NSClassFromString(@"FBMQTTClientManager"); SEL scm = NSSelectorFromString(@"startClientManager");
    Method mstart = mm ? class_getInstanceMethod(mm, scm) : NULL;
    if (mstart) method_setImplementation(mstart, imp_implementationWithBlock(^(id me) { BRLog(@"Messenger 2 : gestionnaire MQTT non démarré"); }));
    if (gDebug) BRTraceMessenger2();
    BRMessengerLive();
    BRLog([NSString stringWithFormat:@"Messenger 2 : session du bridge (compte %@ · %d%d%d)", gAccount ?: @"absent", m1 != NULL, m2 != NULL, ms != NULL]);
}
static void BRMessenger(void) {
    Class st0 = NSClassFromString(@"FBAPISessionStore");
    if (st0 && !class_getInstanceMethod(st0, NSSelectorFromString(@"_fetchedOrCachedAPISession"))) BRMessenger2(st0);
    else {
    // 0. Pas d'écran de connexion : sans session dans le trousseau, l'app reçoit celle du bridge (compte du patch)
    Class st = NSClassFromString(@"FBAPISessionStore");
    SEL s1 = NSSelectorFromString(@"_fetchedOrCachedAPISession"), s2 = NSSelectorFromString(@"_fetchedOrCachedAPISessionWithKeychainLocked:"), s3 = NSSelectorFromString(@"_fetchedOrCachedLoggedInUserID");
    Method m1 = st ? class_getInstanceMethod(st, s1) : NULL, m2 = st ? class_getInstanceMethod(st, s2) : NULL, m3 = st ? class_getInstanceMethod(st, s3) : NULL;
    if (m1) { IMP o = method_getImplementation(m1); method_setImplementation(m1, imp_implementationWithBlock(^id(id me) { id r = ((id (*)(id, SEL))o)(me, s1); return r ?: BRFakeSession(); })); }
    if (m2) { IMP o = method_getImplementation(m2); method_setImplementation(m2, imp_implementationWithBlock(^id(id me, char *locked) { id r = ((id (*)(id, SEL, char *))o)(me, s2, locked); if (!r) { if (locked) *locked = 0; r = BRFakeSession(); } return r; })); }
    if (m3) { IMP o = method_getImplementation(m3); method_setImplementation(m3, imp_implementationWithBlock(^id(id me) { id r = ((id (*)(id, SEL))o)(me, s3); return r ?: gAccount; })); }
    Class lu = NSClassFromString(@"FBAPISessionLoginUUIDManager"); SEL s4 = NSSelectorFromString(@"doesLoginUUIDMatchUserDefaults:");
    Method m4 = lu ? class_getInstanceMethod(lu, s4) : NULL;
    if (m4) method_setImplementation(m4, imp_implementationWithBlock(^BOOL(id me, id uuid) { return YES; }));
    BRLog([NSString stringWithFormat:@"Messenger : session du bridge (compte %@ · %d%d%d%d)", gAccount ?: @"absent", m1 != NULL, m2 != NULL, m3 != NULL, m4 != NULL]);
    }
    // 0 bis. Écran « Le nouveau Messenger / Continuer » (utilisateur déjà connecté) : appui automatique sur Continuer
    Class wv = NSClassFromString(@"MNLoggedInUserWelcomeViewController");
    Method mw = wv ? class_getInstanceMethod(wv, @selector(viewWillAppear:)) : NULL;
    if (mw) {
        IMP o = method_getImplementation(mw);
        method_setImplementation(mw, imp_implementationWithBlock(^(UIViewController *me, BOOL anim) {
            ((void (*)(id, SEL, BOOL))o)(me, @selector(viewWillAppear:), anim);
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.5 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
                SEL tap = NSSelectorFromString(@"loginViewDidTapLoginWithKeychainSSOButton:"), lv = NSSelectorFromString(@"loginView");
                if ([me respondsToSelector:tap]) { BRLog(@"Messenger : Continuer (automatique)"); ((void (*)(id, SEL, id))objc_msgSend)(me, tap, [me respondsToSelector:lv] ? ((id (*)(id, SEL))objc_msgSend)(me, lv) : nil); }
            });
        }));
    }
    Class c = NSClassFromString(@"MQTTMessageSender");
    SEL s = NSSelectorFromString(@"_okToSendViaMQTT");
    Method m = c ? class_getInstanceMethod(c, s) : NULL;
    if (m) method_setImplementation(m, imp_implementationWithBlock(^BOOL(id me) { return NO; }));
    BRLog([NSString stringWithFormat:@"Messenger : envoi HTTP forcé (%d)", m != NULL]);
}
static void BRSetup(void);
__attribute__((constructor)) static void BRInit(void) {
    @autoreleasepool {
        @try { BRSetup(); }
        @catch (NSException *e) { gBase = nil; NSLog(@"[Brigitte] désactivé : %@ %@", e.name, e.reason); @try { BRLog([NSString stringWithFormat:@"exception %@ : %@\n%@", e.name, e.reason, e.callStackSymbols]); } @catch (NSException *e2) { } }
    }
}

static void BRSetup(void) {
    {
        NSBundle *mb = [NSBundle mainBundle];
        NSString *bid = [mb bundleIdentifier];
        if (!bid) return;
        // Twitter 5.0.x met CFBundleVersion dans l'en-tête X-Twitter-Client-Version : s'il manque à l'exécution, l'app plante.
        NSDictionary *info = [mb infoDictionary];
        id ver = [info objectForKey:@"CFBundleVersion"];
        BRLog([NSString stringWithFormat:@"start %@ · %lu clés info · CFBundleVersion=%@ · bundle=%@", bid, (unsigned long)info.count, ver, mb.bundlePath]);
        if (!ver) {
            NSDictionary *disk = [NSDictionary dictionaryWithContentsOfFile:[mb.bundlePath stringByAppendingPathComponent:@"Info.plist"]];
            id v = [disk objectForKey:@"CFBundleVersion"] ?: [disk objectForKey:@"CFBundleShortVersionString"] ?: @"5.0.2";
            CFDictionaryRef ci = CFBundleGetInfoDictionary(CFBundleGetMainBundle());
            if (ci && CFGetTypeID(ci) == CFDictionaryGetTypeID()) CFDictionarySetValue((CFMutableDictionaryRef)ci, CFSTR("CFBundleVersion"), (__bridge CFTypeRef)v);
            BRLog([NSString stringWithFormat:@"CFBundleVersion manquant, remis à %@ (lu : %@)", v, [[mb infoDictionary] objectForKey:@"CFBundleVersion"]]);
        }
        NSDictionary *prefs = [NSDictionary dictionaryWithContentsOfFile:@"/var/mobile/Library/Preferences/fr.leovza.brigitte.plist"];
        if (!prefs) { BRLog(@"préférences illisibles (absentes ou bac à sable)"); return; }
        NSDictionary *all = [prefs objectForKey:@"patches"];
        NSDictionary *p = nil;
        for (NSString *k in all) if ([k caseInsensitiveCompare:bid] == NSOrderedSame) p = [all objectForKey:k];
        if (![p isKindOfClass:[NSDictionary class]] || ![[p objectForKey:@"enabled"] boolValue]) { BRLog(@"pas de patch activé pour cette app"); return; }
        NSString *url = [p objectForKey:@"url"], *tok = [p objectForKey:@"token"];
        NSArray *hosts = [p objectForKey:@"hosts"];
        if (![url isKindOfClass:[NSString class]] || ![tok isKindOfClass:[NSString class]] || ![hosts isKindOfClass:[NSArray class]] || !hosts.count) { BRLog(@"patch incomplet"); return; }
        while ([url hasSuffix:@"/"]) url = [url substringToIndex:url.length - 1];
        gBase = [url copy];
        gToken = (__bridge_transfer NSString *)CFURLCreateStringByAddingPercentEscapes(NULL, (__bridge CFStringRef)tok, NULL, CFSTR("!*'();:@&=+$,/?%#[]"), kCFStringEncodingUTF8);
        NSMutableSet *hs = [NSMutableSet set];
        for (NSString *x in hosts) if ([x isKindOfClass:[NSString class]]) [hs addObject:[x lowercaseString]];
        gHosts = hs;
        gDebug = [[p objectForKey:@"debug"] boolValue];
        { id acc = [p objectForKey:@"account"]; if ([acc isKindOfClass:[NSString class]] || [acc isKindOfClass:[NSNumber class]]) gAccount = [[acc description] copy]; }
        BRSwap([NSURLRequest class], @selector(initWithURL:cachePolicy:timeoutInterval:), (IMP)h_initURL, (IMP *)&o_initURL);
        // Facebook 11.0 : la messagerie MQTT ouvre une socket directe vers mqtt.facebook.com (DNS interne, hors NSURLRequest).
        // Avec le jeton du bridge, Facebook répond CONNACK 5 et l'app se déconnecte (« Session expirée ») : on l'envoie sur 127.0.0.1.
        if ([bid isEqualToString:@"com.facebook.Facebook"]) { gRewriteIPs = YES; BRBlockMQTT(); BRFacebook(YES); }
        if ([bid isEqualToString:@"com.facebook.Messenger"]) { gRewriteIPs = YES; BRBlockMQTT(); BRFacebook(NO); BRMessenger(); }
        BRSwap([NSMutableURLRequest class], @selector(setURL:), (IMP)h_setURL, (IMP *)&o_setURL);
        NSLog(@"[Brigitte] %@ -> %@ (%lu hosts)", bid, gBase, (unsigned long)hs.count);
        BRLog([NSString stringWithFormat:@"ok %@ -> %@ · Brigitte %s · iOS %@", bid, gBase, BR_VERSION, [[UIDevice currentDevice] systemVersion]]);
        BRWatchApp();
    }
}
