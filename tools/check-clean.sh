#!/bin/sh
# Vérifie qu'aucun fichier interdit n'est dans le dépôt avant de le publier (fichiers de Meta, bases, clés, sauvegardes).
cd "$(dirname "$0")/.."
BAD=$(find . -path ./.git -prune -o \( -name "GraphQLQueries.data" -o -name "queryids.json" -o -name "*.db" -o -name "*.pem" -o -name "*.key" -o -name "*.bak*" -o -name "account.json" -o -name "messenger.json" \) -print)
[ -n "$BAD" ] && { echo "FICHIERS INTERDITS :"; echo "$BAD"; exit 1; }
grep -rIl -E "PRIVATE KEY|c_user=[0-9]|auth_token=[0-9a-f]{20}" --exclude-dir=.git --exclude-dir=node_modules --exclude=check-clean.sh . && { echo "secret possible dans les fichiers ci-dessus"; exit 1; }
echo "dépôt propre"
