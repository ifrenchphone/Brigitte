#!/bin/sh
# Brigitte sur Mac (Docker Desktop) : double-clique ce fichier.
cd "$(dirname "$0")"
export BRIGITTE_HOST=$(ipconfig getifaddr en0 || ipconfig getifaddr en1)
docker compose up -d --build && echo "\nBrigitte : http://$BRIGITTE_HOST:8484/brigitte\n" && open "http://$BRIGITTE_HOST:8484/brigitte"
