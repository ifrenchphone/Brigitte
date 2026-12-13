#!/bin/sh
# Brigitte sur Linux : sh start-linux.sh
cd "$(dirname "$0")"
export BRIGITTE_HOST=$(hostname -I | awk '{print $1}')
docker compose up -d --build && echo "Brigitte : http://$BRIGITTE_HOST:8484/brigitte"
