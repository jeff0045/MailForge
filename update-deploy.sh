#!/bin/bash
set -e
cd /home/ubuntu

rm -rf /home/ubuntu/mailforge-old 2>/dev/null || true
mv /home/ubuntu/mailforge /home/ubuntu/mailforge-old
mkdir -p /home/ubuntu/mailforge
tar -xzf mailforge-deploy.tar.gz -C /home/ubuntu/mailforge
rm mailforge-deploy.tar.gz

cp /home/ubuntu/mailforge-old/ecosystem.config.cjs /home/ubuntu/mailforge/
cp /home/ubuntu/mailforge-old/.env /home/ubuntu/mailforge/

cd /home/ubuntu/mailforge
npm ci --silent
npm run build

pm2 restart mailforge --update-env

sleep 3
pm2 status
pm2 logs mailforge --lines 10 --nostream
