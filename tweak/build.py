#!/usr/bin/env python3
"""Brigitte (iPhone) — compile et empaquette fr.leovza.brigitte — leo vza

usage: python3 tweak/build.py [version]   → tweak/build/fr.leovza.brigitte_<version>_iphoneos-arm.deb

Contenu du paquet :
  /Library/MobileSubstrate/DynamicLibraries/Brigitte.dylib (+ .plist : filtre des apps qui ont un bridge)
  /Library/PreferenceBundles/Brigitte.bundle                section Réglages ▸ Brigitte
  /Library/PreferenceLoader/Preferences/Brigitte.plist      entrée dans Réglages
Compilé avec le clang des Command Line Tools et le SDK iPhoneOS 9.3 de Theos (armv7, iOS 5+), symboles
résolus au chargement (-undefined dynamic_lookup), signé ldid. ar + tar.gz écrits ici, sans dpkg-deb.
"""
import io, os, plistlib, subprocess, sys, tarfile, time

HERE = os.path.dirname(os.path.abspath(__file__))
VERSION = sys.argv[1] if len(sys.argv) > 1 else '0.1.0'
SDK = os.environ.get('SDK', os.path.expanduser('~/theos/sdks/iPhoneOS9.3.sdk'))
STUB = os.path.join(HERE, 'stub')
STUB = os.environ.get('STUB', STUB)
OUT = os.path.join(HERE, 'build'); os.makedirs(OUT, exist_ok=True)
NOW = int(time.time())
# apps à charger (bundles du catalogue avec un bridge prêt) ; le dylib ne fait rien si aucun patch n'est activé
BUNDLES = ['com.atebits.Tweetie2', 'com.facebook.Facebook', 'com.facebook.Messenger']

def cc(src, out, kind):
    flags = ['clang', '-arch', 'armv7', '-isysroot', SDK, '-miphoneos-version-min=5.0', '-fobjc-arc', '-Os',
             '-Wno-deprecated-declarations', '-Wno-objc-property-no-attribute', '-nostdlib', '-L' + STUB, '-lSystem',
             '-Wl,-F' + STUB, '-Wl,-needed_framework,Foundation', '-Wl,-needed_framework,CoreFoundation', '-Wl,-undefined,dynamic_lookup']
    # Foundation et CoreFoundation déclarés comme dépendances : dyld les initialise AVANT le constructeur du tweak
    # (sans ça, MobileSubstrate charge le tweak avant que Foundation soit prêt et le premier appel lève une exception).
    flags += [f'-DBR_VERSION="{VERSION}"']
    flags += ['-dynamiclib', '-install_name', '/Library/MobileSubstrate/DynamicLibraries/Brigitte.dylib'] if kind == 'dylib' else ['-bundle']
    r = subprocess.run(flags + [os.path.join(HERE, src), '-o', out], capture_output=True, text=True)
    err = '\n'.join(l for l in r.stderr.splitlines() if 'dynamic_lookup' not in l and 'flat_namespace' not in l)
    if r.returncode: sys.exit(err)
    if err.strip(): print(err)
    subprocess.check_call(['ldid', '-S', out])
    return open(out, 'rb').read()

dylib = cc('Hook.m', os.path.join(OUT, 'Brigitte.dylib'), 'dylib')
prefs = cc('Prefs.m', os.path.join(OUT, 'Brigitte'), 'bundle')

def icon(px):
    p = os.path.join(OUT, f'icon{px}.png')
    subprocess.check_call(['rsvg-convert', '-w', str(px), '-h', str(px), os.path.join(HERE, 'icon.svg'), '-o', p])
    return open(p, 'rb').read()

filt = plistlib.dumps({'Filter': {'Bundles': BUNDLES}})
info = plistlib.dumps({'CFBundleDevelopmentRegion': 'French', 'CFBundleExecutable': 'Brigitte', 'CFBundleIdentifier': 'fr.leovza.brigitte.prefs',
    'CFBundleInfoDictionaryVersion': '6.0', 'CFBundlePackageType': 'BNDL', 'CFBundleShortVersionString': VERSION, 'CFBundleVersion': VERSION,
    'NSPrincipalClass': 'BrigitteListController', 'MinimumOSVersion': '5.0'})
entry = plistlib.dumps({'entry': {'bundle': 'Brigitte', 'cell': 'PSLinkCell', 'detail': 'BrigitteListController', 'icon': 'icon.png',
    'isController': True, 'label': 'Brigitte'}})

files = [
    ('Library/MobileSubstrate/DynamicLibraries/Brigitte.dylib', dylib, 0o755),
    ('Library/MobileSubstrate/DynamicLibraries/Brigitte.plist', filt, 0o644),
    ('Library/PreferenceBundles/Brigitte.bundle/Brigitte', prefs, 0o755),
    ('Library/PreferenceBundles/Brigitte.bundle/Info.plist', info, 0o644),
    ('Library/PreferenceBundles/Brigitte.bundle/icon.png', icon(29), 0o644),
    ('Library/PreferenceBundles/Brigitte.bundle/icon@2x.png', icon(58), 0o644),
    ('Library/PreferenceLoader/Preferences/Brigitte.plist', entry, 0o644),
]
CONTROL = f"""Package: fr.leovza.brigitte
Name: Brigitte
Version: {VERSION}
Architecture: iphoneos-arm
Section: Networking
Maintainer: leo vza
Author: leo vza
Depends: firmware (>= 5.0), mobilesubstrate, preferenceloader
Description: Bridges for iOS 6 apps: Twitter 5.0.3, Facebook 11.0 and Messenger 2.7.2 back on your real accounts.
 Settings ▸ Brigitte: log in with your beta code from iwayback.shop/brigitte, the compatible apps installed on
 the iPhone are detected and patched in one tap. Each app only talks to your own bridge, with a token you can
 revoke from your panel. Private beta.
"""

def tar_gz(entries):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode='w:gz', format=tarfile.GNU_FORMAT) as t:
        seen = set()
        for path, data, mode in entries:
            parts = path.split('/')
            for i in range(1, len(parts)):
                d = './' + '/'.join(parts[:i]) + '/'
                if d not in seen:
                    seen.add(d); ti = tarfile.TarInfo(d); ti.type = tarfile.DIRTYPE; ti.mode = 0o755; ti.mtime = NOW; ti.uname = ti.gname = 'root'; t.addfile(ti)
            ti = tarfile.TarInfo('./' + path); ti.mtime = NOW; ti.uname = ti.gname = 'root'; ti.uid = ti.gid = 0; ti.size = len(data); ti.mode = mode
            t.addfile(ti, io.BytesIO(data))
    return buf.getvalue()

def ar(members):
    out = io.BytesIO(); out.write(b'!<arch>\n')
    for name, data in members:
        out.write(f'{name:<16}{NOW:<12}0     0     100644  {len(data):<10}`\n'.encode()); out.write(data)
        if len(data) % 2: out.write(b'\n')
    return out.getvalue()

size_kb = sum(len(d) for _, d, _ in files) // 1024 + 1
control = tar_gz([('control', (CONTROL + f'Installed-Size: {size_kb}\n').encode(), 0o644)])
deb = ar([('debian-binary', b'2.0\n'), ('control.tar.gz', control), ('data.tar.gz', tar_gz(files))])
path = os.path.join(OUT, f'fr.leovza.brigitte_{VERSION}_iphoneos-arm.deb')
open(path, 'wb').write(deb)
print(path, len(deb), 'octets')
