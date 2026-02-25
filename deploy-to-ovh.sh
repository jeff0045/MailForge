#!/bin/bash
# MailForge - Deploy to OVH Production Server
# Usage: ./deploy-to-ovh.sh

set -e

echo "🚀 MailForge Deployment to OVH"
echo "=============================="
echo ""

# Check for required environment variables
if [ -z "$OVH_SSH_HOST" ] || [ -z "$OVH_SSH_USER" ] || [ -z "$OVH_SSH_PASSWORD" ]; then
    echo "❌ Error: Missing OVH SSH credentials in environment"
    echo "Required: OVH_SSH_HOST, OVH_SSH_USER, OVH_SSH_PASSWORD"
    exit 1
fi

echo "📦 Step 1: Creating deployment archive..."
tar --exclude='node_modules' \
    --exclude='.git' \
    --exclude='*.log' \
    --exclude='.cache' \
    --exclude='attached_assets' \
    --exclude='.upm' \
    --exclude='.config' \
    --exclude='dist' \
    -czf /tmp/mailforge-deploy.tar.gz .

echo "📤 Step 2: Uploading to OVH server ($OVH_SSH_HOST)..."
sshpass -p "$OVH_SSH_PASSWORD" scp -o StrictHostKeyChecking=no \
    /tmp/mailforge-deploy.tar.gz \
    "$OVH_SSH_USER@$OVH_SSH_HOST:/home/ubuntu/"

echo "🔧 Step 3: Deploying on OVH server..."
sshpass -p "$OVH_SSH_PASSWORD" ssh -o StrictHostKeyChecking=no \
    "$OVH_SSH_USER@$OVH_SSH_HOST" << 'REMOTE_SCRIPT'

cd /home/ubuntu/mailforge

# Backup current version
if [ -d "server" ]; then
    echo "   Backing up current version..."
    cp -r server server.backup 2>/dev/null || true
fi

# Extract new code
echo "   Extracting new code..."
tar -xzf /home/ubuntu/mailforge-deploy.tar.gz

# Install dependencies (including dev for build)
echo "   Installing dependencies..."
npm install 2>&1 | tail -5

# Build the application
echo "   Building application..."
npm run build 2>&1 | tail -10

# Restart application
echo "   Restarting application..."
pm2 restart mailforge --update-env

# Wait for startup
sleep 3

# Show status
echo ""
pm2 status
echo ""
pm2 logs mailforge --lines 5 --nostream

REMOTE_SCRIPT

echo ""
echo "✅ Deployment complete!"
echo "🌐 Application: http://$OVH_SSH_HOST"
echo ""

# Quick health check
HTTP_STATUS=$(curl -s -o /dev/null -w "%{http_code}" "http://$OVH_SSH_HOST/" --max-time 10 || echo "000")
if [ "$HTTP_STATUS" = "200" ]; then
    echo "✅ Health check: Application responding (HTTP 200)"
else
    echo "⚠️  Health check: HTTP $HTTP_STATUS - Check PM2 logs on server"
fi
