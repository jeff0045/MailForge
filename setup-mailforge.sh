#!/bin/bash
set -e
cd /home/ubuntu/mailforge

echo "Installing dependencies..."
npm ci

echo "Building application..."
npm run build

echo "Running database migrations..."
npm run db:push

echo "Starting application with PM2..."
pm2 delete mailforge 2>/dev/null || true
pm2 start npm --name "mailforge" -- run start
pm2 save
pm2 startup

echo "Setup complete!"
pm2 status
