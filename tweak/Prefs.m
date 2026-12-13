// Brigitte — section Réglages ▸ Brigitte — leo vza
// Connexion au compte Brigitte, détection des apps installées qui ont un bridge, activation des patchs.
// Tout est écrit dans /var/mobile/Library/Preferences/fr.leovza.brigitte.plist, lu par Brigitte.dylib au lancement des apps.
#import <UIKit/UIKit.h>
#import <objc/runtime.h>

@interface PSSpecifier : NSObject
+ (id)preferenceSpecifierNamed:(NSString *)name target:(id)target set:(SEL)set get:(SEL)get detail:(Class)detail cell:(int)cell edit:(Class)edit;
+ (id)groupSpecifierWithName:(NSString *)name;
+ (id)emptyGroupSpecifier;
- (void)setProperty:(id)v forKey:(NSString *)k;
- (id)propertyForKey:(NSString *)k;
@property (retain, nonatomic) NSString *identifier;
@property (nonatomic) SEL buttonAction;
@property (retain, nonatomic) NSDictionary *titleDictionary;
@end
@interface PSListController : UIViewController { NSArray *_specifiers; }
- (NSArray *)specifiers;
- (void)reloadSpecifiers;
- (void)setSpecifiers:(NSArray *)s;
@end
enum { PSGroupCell = 0, PSLinkCell = 1, PSLinkListCell = 2, PSListItemCell = 3, PSTitleValueCell = 4, PSSliderCell = 5, PSSwitchCell = 6, PSStaticTextCell = 7, PSEditTextCell = 8, PSSegmentCell = 9, PSGiantIconCell = 10, PSGiantCell = 11, PSSecureEditTextCell = 12, PSButtonCell = 13, PSEditTextViewCell = 14 };


// action d'un bouton : propriété buttonAction si présente, sinon l'ivar « action » (anciennes versions de Preferences)
static void BRAction(PSSpecifier *s, SEL a) {
    if ([s respondsToSelector:@selector(setButtonAction:)]) { s.buttonAction = a; return; }
    Ivar iv = class_getInstanceVariable(object_getClass(s), "action");
    if (iv) *(SEL *)((__bridge void *)s + ivar_getOffset(iv)) = a;
}

#define PREFS @"/var/mobile/Library/Preferences/fr.leovza.brigitte.plist"
#define DEFAULT_SERVER @"http://iwayback.shop/brigitte"

static BOOL FR(void) { NSString *l = [[NSLocale preferredLanguages] count] ? [[NSLocale preferredLanguages] objectAtIndex:0] : @"en"; return [l hasPrefix:@"fr"]; }
#define T(fr, en) (FR() ? (fr) : (en))

@interface BrigitteListController : PSListController <UIAlertViewDelegate>
@property (strong) NSMutableDictionary *prefs;
@property (copy) NSString *userField, *passField, *status;
@property BOOL busy;
@end

@implementation BrigitteListController

- (NSMutableDictionary *)load {
    NSMutableDictionary *d = [NSMutableDictionary dictionaryWithContentsOfFile:PREFS] ?: [NSMutableDictionary dictionary];
    if (![[d objectForKey:@"server"] length]) [d setObject:DEFAULT_SERVER forKey:@"server"];
    return d;
}
- (void)save { [self.prefs writeToFile:PREFS atomically:YES]; }
- (NSString *)server { NSString *s = [self.prefs objectForKey:@"server"]; while ([s hasSuffix:@"/"]) s = [s substringToIndex:s.length - 1]; return s; }

// Serveur Brigitte : officiel (iwayback.shop) ou installation Docker personnelle (13 déc. 2026)
- (id)getServer:(PSSpecifier *)s { NSString *v = [self server]; return [v isEqualToString:DEFAULT_SERVER] ? @"" : v; }
- (void)setServer:(id)v spec:(PSSpecifier *)s {
    NSString *x = [[v description] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (!x.length) x = DEFAULT_SERVER;
    if (![x hasPrefix:@"http://"] && ![x hasPrefix:@"https://"]) x = [@"http://" stringByAppendingString:x];
    while ([x hasSuffix:@"/"]) x = [x substringToIndex:x.length - 1];
    if ([[NSURL URLWithString:x].path length] < 2) x = [x stringByAppendingString:@"/brigitte"];
    if ([x isEqualToString:[self server]]) return;
    [self.prefs setObject:x forKey:@"server"];
    // nouveau serveur : le jeton et les bridges de l'ancien ne valent plus
    [self.prefs removeObjectForKey:@"device_token"]; [self.prefs removeObjectForKey:@"username"]; [self.prefs removeObjectForKey:@"patches"];
    [self save]; self.status = [NSString stringWithFormat:T(@"Serveur : %@.", @"Server: %@."), x];
    [self rebuild];
    if (![x isEqualToString:DEFAULT_SERVER]) [self login]; // serveur perso : connexion directe, sans code
}
- (id)specifiers {
    if (!self.prefs) self.prefs = [self load];
    if (_specifiers) return _specifiers;
    NSMutableArray *a = [NSMutableArray array];
    NSString *tokenStr = [self.prefs objectForKey:@"device_token"];
    PSSpecifier *g;

    g = [PSSpecifier groupSpecifierWithName:T(@"Serveur", @"Server")];
    [g setProperty:T(@"Laisse vide pour le serveur officiel (iwayback.shop). Si tu héberges ton propre Brigitte (Docker), mets son adresse, par exemple 192.168.1.20:8484.", @"Leave empty for the official server (iwayback.shop). If you host your own Brigitte (Docker), enter its address, e.g. 192.168.1.20:8484.") forKey:@"footerText"];
    [a addObject:g];
    { PSSpecifier *sv = [PSSpecifier preferenceSpecifierNamed:T(@"Adresse", @"Address") target:self set:@selector(setServer:spec:) get:@selector(getServer:) detail:nil cell:PSEditTextCell edit:nil];
      [sv setProperty:@YES forKey:@"noAutoCorrect"]; [sv setProperty:@"none" forKey:@"autoCaps"]; [sv setProperty:@"iwayback.shop" forKey:@"placeholder"]; [sv setProperty:@3 forKey:@"keyboard"]; [a addObject:sv]; }

    g = [PSSpecifier groupSpecifierWithName:T(@"Compte Brigitte", @"Brigitte account")];
    if (tokenStr.length) {
        [g setProperty:T(@"Tes apps compatibles se reconnectent à tes vrais comptes via ton bridge personnel.", @"Your compatible apps reconnect to your real accounts through your personal bridge.") forKey:@"footerText"];
        [a addObject:g];
        PSSpecifier *s = [PSSpecifier preferenceSpecifierNamed:T(@"Connecté", @"Logged in") target:self set:nil get:@selector(valueUser:) detail:nil cell:PSTitleValueCell edit:nil];
        [a addObject:s];
        s = [PSSpecifier preferenceSpecifierNamed:T(@"Actualiser les apps", @"Refresh apps") target:self set:nil get:nil detail:nil cell:PSButtonCell edit:nil];
        BRAction(s, @selector(refresh)); [a addObject:s];
        s = [PSSpecifier preferenceSpecifierNamed:T(@"Se déconnecter", @"Log out") target:self set:nil get:nil detail:nil cell:PSButtonCell edit:nil];
        BRAction(s, @selector(logout)); [a addObject:s];
    } else {
        BOOL own = ![[self server] isEqualToString:DEFAULT_SERVER];
        [g setProperty:own ? T(@"Ton serveur Brigitte perso : pas de code, touche Se connecter.", @"Your own Brigitte server: no code, just tap Log in.")
                           : T(@"Entre ton code bêta (le même que sur iwayback.shop/brigitte). Pas de compte à créer.", @"Enter your beta code (the same as on iwayback.shop/brigitte). No account to create.") forKey:@"footerText"];
        [a addObject:g];
        PSSpecifier *s;
        if (!own) { // 12 déc. 2026 : connexion par code bêta seul (plus de comptes)
            s = [PSSpecifier preferenceSpecifierNamed:T(@"Code", @"Code") target:self set:@selector(setUser:spec:) get:@selector(getUser:) detail:nil cell:PSEditTextCell edit:nil];
            [s setProperty:@YES forKey:@"noAutoCorrect"]; [s setProperty:@"allCharacters" forKey:@"autoCaps"]; [s setProperty:@"XXXX-XXXX" forKey:@"placeholder"]; [a addObject:s];
        }
        s = [PSSpecifier preferenceSpecifierNamed:T(@"Se connecter", @"Log in") target:self set:nil get:nil detail:nil cell:PSButtonCell edit:nil];
        BRAction(s, @selector(login)); [a addObject:s];
    }

    if (tokenStr.length) {
        NSDictionary *patches = [self.prefs objectForKey:@"patches"];
        NSArray *installed = [self.prefs objectForKey:@"installed_names"] ?: @[];
        g = [PSSpecifier groupSpecifierWithName:T(@"Apps de cet iPhone", @"Apps on this iPhone")];
        if (!patches.count) {
            [g setProperty:installed.count
                ? [NSString stringWithFormat:T(@"Apps compatibles installées : %@. Crée leur bridge dans ton panel, puis touche « Actualiser les apps ».", @"Compatible apps installed: %@. Create their bridge in your panel, then tap “Refresh apps”."), [installed componentsJoinedByString:@", "]]
                : T(@"Aucune app compatible installée pour l'instant (Twitter 5.0.3 pour commencer).", @"No compatible app installed yet (Twitter 5.0.3 to start with).") forKey:@"footerText"];
            [a addObject:g];
        } else {
            [g setProperty:T(@"Quitte l'app (multitâche) puis relance-la après un changement.", @"Quit the app (multitasking) and relaunch it after a change.") forKey:@"footerText"];
            [a addObject:g];
            for (NSString *bid in [[patches allKeys] sortedArrayUsingSelector:@selector(compare:)]) {
                NSDictionary *p = [patches objectForKey:bid];
                NSString *name = [p objectForKey:@"name"] ?: bid;
                PSSpecifier *s = [PSSpecifier preferenceSpecifierNamed:name target:self set:@selector(setPatch:spec:) get:@selector(getPatch:) detail:nil cell:PSSwitchCell edit:nil];
                [s setProperty:bid forKey:@"bundle"];
                [a addObject:s];
                NSString *st = ![[p objectForKey:@"connected"] boolValue] ? T(@"compte pas encore connecté dans le panel", @"account not connected in the panel yet")
                    : ![[p objectForKey:@"ready"] boolValue] ? T(@"bridge pas encore disponible", @"bridge not available yet")
                    : [NSString stringWithFormat:T(@"prêt · @%@", @"ready · @%@"), [p objectForKey:@"account"] ?: @"?"];
                PSSpecifier *info = [PSSpecifier preferenceSpecifierNamed:T(@"État", @"Status") target:self set:nil get:@selector(valueStatic:) detail:nil cell:PSTitleValueCell edit:nil];
                [info setProperty:st forKey:@"value"]; [a addObject:info];
            }
        }
    }

    g = [PSSpecifier emptyGroupSpecifier];
    [g setProperty:[NSString stringWithFormat:@"%@%@", self.status.length ? [self.status stringByAppendingString:@"\n\n"] : @"", T(@"Brigitte — bridges pour iOS 6 · leo vza", @"Brigitte — bridges for iOS 6 · leo vza")] forKey:@"footerText"];
    [a addObject:g];
    PSSpecifier *s = [PSSpecifier preferenceSpecifierNamed:T(@"Ouvrir mon panel", @"Open my panel") target:self set:nil get:nil detail:nil cell:PSButtonCell edit:nil];
    BRAction(s, @selector(openPanel)); [a addObject:s];

    _specifiers = a;
    return _specifiers;
}

- (id)getUser:(id)s { return self.userField ?: [self.prefs objectForKey:@"username"]; }
- (void)setUser:(id)v spec:(id)s { self.userField = v; }
- (id)getPass:(id)s { return self.passField; }
- (void)setPass:(id)v spec:(id)s { self.passField = v; }
- (id)valueUser:(id)s { return [self.prefs objectForKey:@"username"]; }
- (id)valueStatic:(PSSpecifier *)s { return [s propertyForKey:@"value"]; }
- (id)getPatch:(PSSpecifier *)s { return [[[self.prefs objectForKey:@"patches"] objectForKey:[s propertyForKey:@"bundle"]] objectForKey:@"enabled"] ?: @NO; }
- (void)setPatch:(id)v spec:(PSSpecifier *)s {
    NSMutableDictionary *all = [[self.prefs objectForKey:@"patches"] mutableCopy];
    NSString *bid = [s propertyForKey:@"bundle"];
    NSMutableDictionary *p = [[all objectForKey:bid] mutableCopy]; if (!p) return;
    [p setObject:@([v boolValue]) forKey:@"enabled"]; [all setObject:p forKey:bid];
    [self.prefs setObject:all forKey:@"patches"]; [self save];
}

- (void)rebuild { _specifiers = nil; [self reloadSpecifiers]; }
- (void)say:(NSString *)title msg:(NSString *)msg {
    [[[UIAlertView alloc] initWithTitle:title message:msg delegate:nil cancelButtonTitle:@"OK" otherButtonTitles:nil] show];
}

// requête HTTP synchrone en arrière-plan ; rappel sur le fil principal avec le JSON (ou nil) et le code HTTP
- (void)call:(NSString *)method path:(NSString *)path form:(NSDictionary *)form done:(void (^)(id json, NSInteger code))done {
    NSMutableURLRequest *r = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:[[self server] stringByAppendingString:path]] cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:25];
    r.HTTPMethod = method;
    NSString *tk = [self.prefs objectForKey:@"device_token"]; if (tk.length) [r setValue:tk forHTTPHeaderField:@"X-Brigitte-Token"];
    if (form) {
        NSMutableArray *parts = [NSMutableArray array];
        for (NSString *k in form) {
            NSString *v = (__bridge_transfer NSString *)CFURLCreateStringByAddingPercentEscapes(NULL, (__bridge CFStringRef)[[form objectForKey:k] description], NULL, CFSTR("!*'();:@&=+$,/?%#[]"), kCFStringEncodingUTF8);
            [parts addObject:[NSString stringWithFormat:@"%@=%@", k, v]];
        }
        r.HTTPBody = [[parts componentsJoinedByString:@"&"] dataUsingEncoding:NSUTF8StringEncoding];
        [r setValue:@"application/x-www-form-urlencoded" forHTTPHeaderField:@"Content-Type"];
    }
    self.busy = YES;
    [[UIApplication sharedApplication] setNetworkActivityIndicatorVisible:YES];
    dispatch_async(dispatch_get_global_queue(DISPATCH_QUEUE_PRIORITY_DEFAULT, 0), ^{
        NSHTTPURLResponse *resp = nil; NSError *err = nil;
        NSData *d = [NSURLConnection sendSynchronousRequest:r returningResponse:&resp error:&err];
        id j = d ? [NSJSONSerialization JSONObjectWithData:d options:0 error:nil] : nil;
        dispatch_async(dispatch_get_main_queue(), ^{
            self.busy = NO;
            [[UIApplication sharedApplication] setNetworkActivityIndicatorVisible:NO];
            done(j, resp ? resp.statusCode : 0);
        });
    });
}

- (void)login {
    [self.view endEditing:YES];
    if (self.busy) return;
    NSString *u = [self.userField ?: [self.prefs objectForKey:@"username"] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceCharacterSet]];
    BOOL own = ![[self server] isEqualToString:DEFAULT_SERVER]; // serveur perso (Docker) : pas de code
    if (!u.length && !own) { [self say:@"Brigitte" msg:T(@"Entre ton code bêta.", @"Enter your beta code.")]; return; }
    if (!u) u = @"";
    [self call:@"POST" path:@"/api/login" form:@{ @"code": u, @"device": [[UIDevice currentDevice] name] ?: @"iPhone" } done:^(id j, NSInteger code) {
        if (code == 200 && [[j objectForKey:@"token"] length]) {
            [self.prefs setObject:[j objectForKey:@"token"] forKey:@"device_token"];
            [self.prefs setObject:[j objectForKey:@"username"] ?: u forKey:@"username"];
            self.passField = nil; [self save]; [self refresh];
        } else {
            [self say:@"Brigitte" msg:code == 401 ? T(@"Code inconnu ou désactivé.", @"Unknown or disabled code.")
                : code == 429 ? T(@"Trop d'essais, réessaie dans 10 minutes.", @"Too many attempts, try again in 10 minutes.")
                : T(@"Impossible de joindre Brigitte. Vérifie ta connexion.", @"Can't reach Brigitte. Check your connection.")];
        }
    }];
}

// bundle → nom des apps du catalogue installées sur cet iPhone (iOS 5/6 : cache de l'installeur)
- (NSDictionary *)installedFrom:(NSArray *)catalog {
    NSDictionary *inst = [NSDictionary dictionaryWithContentsOfFile:@"/var/mobile/Library/Caches/com.apple.mobile.installation.plist"];
    NSMutableSet *have = [NSMutableSet set];
    for (NSString *k in [[inst objectForKey:@"User"] allKeys]) [have addObject:[k lowercaseString]];
    for (NSString *k in [[inst objectForKey:@"System"] allKeys]) [have addObject:[k lowercaseString]];
    NSMutableDictionary *out = [NSMutableDictionary dictionary];
    for (NSDictionary *a in catalog) { NSString *b = [a objectForKey:@"bundle"]; if ([b isKindOfClass:[NSString class]] && [have containsObject:[b lowercaseString]]) [out setObject:[a objectForKey:@"name"] ?: b forKey:b]; }
    return out;
}

- (void)refresh {
    if (self.busy) return;
    [self call:@"GET" path:@"/api/catalog" form:nil done:^(id cat, NSInteger code) {
        if (code != 200) { self.status = T(@"Catalogue indisponible.", @"Catalog unavailable."); [self rebuild]; return; }
        NSDictionary *inst = [self installedFrom:[cat objectForKey:@"apps"]];
        [self.prefs setObject:[[inst allValues] sortedArrayUsingSelector:@selector(compare:)] forKey:@"installed_names"];
        NSString *apps = [[inst allKeys] componentsJoinedByString:@","];
        [self call:@"GET" path:[@"/api/patches?apps=" stringByAppendingString:apps.length ? apps : @"none"] form:nil done:^(id j, NSInteger code2) {
            if (code2 == 401) { [self.prefs removeObjectForKey:@"device_token"]; [self save]; self.status = T(@"Cet iPhone a été déconnecté depuis le panel. Reconnecte-toi.", @"This iPhone was logged out from the panel. Log in again."); [self rebuild]; return; }
            if (code2 != 200) { self.status = T(@"Impossible de récupérer tes bridges.", @"Couldn't fetch your bridges."); [self rebuild]; return; }
            NSDictionary *old = [self.prefs objectForKey:@"patches"];
            NSMutableDictionary *all = [NSMutableDictionary dictionary];
            for (NSDictionary *p in [j objectForKey:@"patches"]) {
                NSString *bid = [p objectForKey:@"bundle"]; if (![bid isKindOfClass:[NSString class]]) continue;
                NSMutableDictionary *m = [NSMutableDictionary dictionary];
                for (NSString *k in @[@"name", @"url", @"token", @"account", @"hosts", @"client_id"]) { id v = [p objectForKey:k]; if (v && v != [NSNull null]) [m setObject:v forKey:k]; }
                [m setObject:@([[p objectForKey:@"connected"] boolValue]) forKey:@"connected"];
                [m setObject:@([[p objectForKey:@"ready"] boolValue]) forKey:@"ready"];
                id was = [[old objectForKey:bid] objectForKey:@"enabled"];
                [m setObject:was ?: @([[p objectForKey:@"ready"] boolValue]) forKey:@"enabled"];
                [all setObject:m forKey:bid];
            }
            [self.prefs setObject:all forKey:@"patches"];
            [self.prefs setObject:@([[NSDate date] timeIntervalSince1970]) forKey:@"refreshed"];
            [self save];
            NSDateFormatter *f = [NSDateFormatter new]; f.dateStyle = NSDateFormatterNoStyle; f.timeStyle = NSDateFormatterShortStyle;
            self.status = [NSString stringWithFormat:T(@"Mis à jour à %@.", @"Updated at %@."), [f stringFromDate:[NSDate date]]];
            [self rebuild];
        }];
    }];
}

- (void)logout {
    if (self.busy) return;
    [self call:@"POST" path:@"/api/logout" form:@{} done:^(id j, NSInteger code) {
        [self.prefs removeObjectForKey:@"device_token"]; [self.prefs removeObjectForKey:@"patches"]; [self.prefs removeObjectForKey:@"installed_names"];
        [self save]; self.status = nil; [self rebuild];
    }];
}

- (void)openPanel { [[UIApplication sharedApplication] openURL:[NSURL URLWithString:[[self server] stringByAppendingString:@"/panel"]]]; }

@end
