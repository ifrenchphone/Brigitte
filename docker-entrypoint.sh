#!/bin/sh
# Lanceur Brigitte : démarre la dernière mise à jour installée (DATA/app/<version>), sinon la version de l'image.
# Une mise à jour qui ne démarre pas (marqueur « booting » jamais effacé par le serveur) est abandonnée : retour à la
# version précédente si elle existe, sinon à celle de l'image.
APP=${BRIGITTE_IMAGE_DIR:-/app}
D=${DATA_DIR:-/data}/app
if [ -f "$D/current" ]; then
  V=$(cat "$D/current")
  if [ -f "$D/booting" ] && [ "$(cat "$D/booting")" = "$V" ]; then
    echo "Brigitte : la version $V n'a pas démarré correctement"
    rm -f "$D/booting"
    P=$(cat "$D/previous" 2>/dev/null)
    if [ -n "$P" ] && [ -f "$D/$P/server.js" ]; then echo "Brigitte : retour à la version $P"; echo "$P" > "$D/current"; rm -f "$D/previous"; V=$P
    else echo "Brigitte : retour à la version de l'image"; rm -f "$D/current"; V=""; fi
  fi
  if [ -n "$V" ] && [ -f "$D/$V/server.js" ]; then APP="$D/$V"; echo "$V" > "$D/booting"; fi
fi
cd "$APP" && exec node --disable-warning=ExperimentalWarning server.js "$@"
