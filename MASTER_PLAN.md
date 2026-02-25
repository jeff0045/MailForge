# MailForge Master Plan
> Enterprise Email Delivery Platform - Production Configuration & Deployment Guide

**Last Updated:** 2026-01-11  
**Version:** 2.0.0  
**Status:** MVP Phase 2 Complete

---

## Table of Contents
1. [Infrastructure Overview](#1-infrastructure-overview)
2. [DNS Configuration](#2-dns-configuration)
3. [Environment Variables](#3-environment-variables)
4. [2026 Compliance Requirements](#4-2026-compliance-requirements)
5. [Warmup Schedule](#5-warmup-schedule)
6. [Monitoring & Alerts](#6-monitoring--alerts)
7. [Pre-Launch Checklist](#7-pre-launch-checklist)
8. [Deployment Procedures](#8-deployment-procedures)

---

## 1. Infrastructure Overview

### Production Stack
| Component | Technology | Purpose |
|-----------|------------|---------|
| Frontend | React + Vite + Tailwind CSS | Linear-inspired admin dashboard |
| Backend | Node.js + Express | REST API server |
| Database | PostgreSQL (Neon) | Persistent storage |
| ORM | Drizzle | Type-safe database access |
| State | TanStack Query | Client-side caching |

### SMTP Nodes
| Node | Type | Host | Limits |
|------|------|------|--------|
| Primary VPS | Postfix + OpenDKIM | 72.60.92.4 | 500/hr, 5000/day |

### Sending Domains
| Domain | Node | DKIM Selector | Status |
|--------|------|---------------|--------|
| play-777-now.com | Primary VPS | mail | Verified |

---

## 2. DNS Configuration

### Required Records for play-777-now.com

#### SPF Record
```
Type: TXT
Host: @
Value: v=spf1 ip4:72.60.92.4 ip6:2a02:4780:28:57a5::1 ~all
TTL: 3600
```

#### DKIM Record
```
Type: TXT
Host: mail._domainkey
Value: v=DKIM1; k=rsa; p=MIIBIjAN... (2048-bit key)
TTL: 3600
```

#### DMARC Record
```
Type: TXT
Host: _dmarc
Value: v=DMARC1; p=none; rua=mailto:dmarc@play-777-now.com; pct=100
TTL: 3600
```
> **Note:** Upgrade to `p=quarantine` after 30 days of monitoring, then `p=reject` after 60 days.

#### PTR Record (Reverse DNS)
```
IP: 72.60.92.4
Current PTR: srv1261854.hstgr.cloud (default Hostinger)
Recommended PTR: mail.play-777-now.com
```
> **Action Required:** Configure PTR record via Hostinger VPS control panel to match your sending domain.
> Current default hostname may trigger spam filters.

### Cloudflare Integration
- **Zone ID:** 2c5d55ac81301bf4b0c6e78ff312f9e4
- **API Token:** Stored securely in database
- **Auto-setup:** DNS records can be created via `/api/domains/:id/dns/setup`

---

## 3. Environment Variables

### Required Secrets
| Variable | Description | Where to Set |
|----------|-------------|--------------|
| DATABASE_URL | PostgreSQL connection string | Auto-configured by Replit |
| SESSION_SECRET | Express session encryption | Replit Secrets |
| DMARC_IMAP_HOST | IMAP server for DMARC reports | Replit Secrets |
| DMARC_IMAP_USER | IMAP username | Replit Secrets |
| DMARC_IMAP_PASSWORD | IMAP password | Replit Secrets |
| ALERT_WEBHOOK_URL | Webhook for alerts (Slack/Discord) | Replit Secrets |
| ALERT_WEBHOOK_SECRET | HMAC signing key for webhooks | Replit Secrets |

### Auto-Generated (Do Not Modify)
- PGHOST, PGPORT, PGUSER, PGPASSWORD, PGDATABASE

---

## 4. 2026 Compliance Requirements

### Google/Yahoo Bulk Sender Rules (5,000+ daily)
| Requirement | Threshold | Our Implementation |
|-------------|-----------|-------------------|
| SPF/DKIM/DMARC | Required | DNS verification + multi-resolver checks |
| DKIM Key Strength | 2048-bit minimum | Validated in pre-launch check |
| TLS Encryption | TLS 1.2+ | Enforced in email sender |
| One-Click Unsubscribe | RFC 8058 | `List-Unsubscribe` + `List-Unsubscribe-Post` headers |
| Spam Complaint Rate | < 0.1% | Auto-pause at threshold |
| Bounce Rate | < 5% | Auto-slowdown at elevated rates |
| Open Rate | > 10% (15% for bulk) | Tracked per campaign |

### Authentication Alignment
- **SPF Alignment:** `From:` domain must match envelope sender
- **DKIM Alignment:** `From:` domain must match DKIM `d=` domain
- **DMARC Alignment:** At least one of SPF or DKIM must align

---

## 5. Warmup Schedule

### 2026 "Trust-First" Warmup Philosophy
In 2026, the primary goal of warmup is to generate **positive trust signals** (opens, replies, marked as "not spam") rather than just high volume. Quality engagement matters more than quantity.

### 8-Week Progressive Schedule
| Week | Daily Volume | Strategy | Target Metrics |
|------|--------------|----------|----------------|
| Week 1 | 5-20 | Send only to your most engaged contacts (opened/clicked in last 30 days) | > 40% open rate, 0% complaints |
| Week 2 | 20-50 | Expand to 60-day engaged users, add reply prompts | > 35% open rate, < 0.05% complaints |
| Week 3 | 50-150 | Include 90-day engaged users, A/B test subject lines | > 30% open rate, < 0.08% complaints |
| Week 4 | 150-500 | Full active list (opened in last 6 months) | > 25% open rate, < 0.1% complaints |
| Week 5 | 500-1,500 | Begin adding older subscribers cautiously | > 20% open rate, < 0.1% complaints |
| Week 6 | 1,500-3,000 | Approaching bulk threshold (5,000/day) | > 18% open rate, < 0.1% complaints |
| Week 7 | 3,000-5,000 | Cross bulk sender threshold, stricter monitoring | > 15% open rate, < 0.1% complaints |
| Week 8+ | 5,000+ | Full volume with established reputation | > 15% open rate, < 0.1% complaints |

### Key Warmup Principles
1. **Engagement-First Selection:** Always prioritize recently engaged contacts
2. **Reply Prompts:** Include questions to encourage replies (positive trust signal)
3. **Gradual Expansion:** Only expand audience when metrics remain healthy
4. **Pause on Red Flags:** Any metric breach = pause and investigate

### Volume Calculation Formula
```javascript
// Base calculation for daily limits
Week 1-4:  engaged_30d * 0.1 → engaged_180d * 0.5
Week 5-6:  previous_week * 1.5 (cap at 3,000)
Week 7+:   previous_week * 1.2 (cap at hard_daily_limit)
```

### Automatic Adjustments
| Condition | Action |
|-----------|--------|
| Bounce rate > 5% | **Auto-pause** - Clean list before resuming |
| Complaint rate > 0.1% | **Auto-pause** - Review content immediately |
| Bounce rate 3-5% | **Auto-slowdown (30%)** - Reduce volume |
| Complaint rate 0.05-0.1% | **Auto-slowdown (30%)** - Audit recipients |
| Open rate > 30% + no issues | **Auto-speedup (15%)** - Accelerate growth |
| Resume from pause | **Drop back 3 days** - Rebuild trust gradually |

### Bulk Sender Threshold (5,000/day)
Once crossing 5,000 emails/day, Google/Yahoo enforce stricter rules:
- DMARC policy must not be `none` (upgrade to `quarantine` or `reject`)
- One-click unsubscribe is mandatory
- Complaint rate hard limit of 0.1%
- Open rate minimum of 15%

---

## 6. Monitoring & Alerts

### Alert Triggers
| Metric | Warning | Critical |
|--------|---------|----------|
| Spam Complaint Rate | > 0.05% | > 0.1% |
| Bounce Rate | > 3% | > 5% |
| Blacklist Detection | Any listing | Major list (Spamhaus) |
| DMARC Failures | > 10% | > 20% spike |
| Queue Backlog | > 1000 | > 5000 |

### Webhook Payload
```json
{
  "type": "complaint_spike",
  "severity": "critical",
  "message": "Spam complaint rate exceeded 0.1%",
  "timestamp": "2026-01-11T04:00:00Z",
  "metadata": { "rate": 0.12, "domain": "play-777-now.com" }
}
```

### DMARC Report Schedule
- **Fetch Time:** Daily at 04:00 UTC
- **Source:** Configured IMAP mailbox
- **Processing:** XML parsing with threat classification

---

## 7. Pre-Launch Checklist

Run via: `GET /api/prelaunch/:domainId`

### Technical Authentication
- [ ] SPF record exists and is valid (< 10 DNS lookups)
- [ ] DKIM record propagated (all 4 global resolvers)
- [ ] DKIM key is 2048-bit or stronger
- [ ] DMARC policy published

### Infrastructure
- [ ] PTR record configured (matches sending domain)
- [ ] TLS 1.2+ enforced
- [ ] RFC 8058 unsubscribe headers configured

### List & Hygiene
- [ ] Contact list cleaned (< 2% invalid)
- [ ] Sending IP not blacklisted

### Sending Strategy
- [ ] Warmup schedule enabled
- [ ] Daily limits configured

### Monitoring
- [ ] Spam complaint rate < 0.1%
- [ ] Bounce rate < 5%

---

## 8. Deployment Procedures

### Development
```bash
npm run dev          # Start development server
npm run db:push      # Push schema changes
```

### Pre-Deployment Checks
1. Run pre-launch check for all active domains
2. Verify DNS propagation across global resolvers
3. Check IP reputation (no blacklist entries)
4. Confirm DMARC reports are being received
5. Test alert webhook integration

### Production Deployment
1. Click "Deploy" in Replit
2. Verify health endpoint responds
3. Monitor first hour of sending
4. Check Google Postmaster Tools within 24 hours

### Rollback Procedure
1. Use Replit checkpoints to restore previous state
2. Database rollbacks available via Replit DB panel
3. DNS changes: Revert via Cloudflare dashboard

---

## API Quick Reference

### Core Endpoints
| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/prelaunch/:domainId` | GET | Run pre-launch verification |
| `/api/health-report` | GET | Generate health report |
| `/api/dmarc/summary` | GET | DMARC authentication stats |
| `/api/reputation/scan` | GET | IP reputation scan |
| `/api/alerts` | GET | Recent system alerts |

### DNS Management
| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/domains/:id/dns/verify` | GET | Verify DNS records |
| `/api/domains/:id/dns/setup` | POST | Auto-configure via Cloudflare |
| `/api/dns/dkim/:domain/:selector` | GET | Multi-resolver DKIM check |

---

## Support & Escalation

### Common Issues
| Issue | Solution |
|-------|----------|
| DKIM not propagating | Wait 24-48 hours, verify with multi-resolver check |
| High bounce rate | Pause sending, clean list, verify addresses |
| Blacklisted IP | Request delisting, identify spam source |
| DMARC failures | Check SPF/DKIM alignment, review reports |

### Monitoring Tools
- **Google Postmaster Tools:** domain reputation & spam rate
- **MXToolbox:** blacklist monitoring
- **DMARCian:** DMARC report analysis (alternative)

---

*This document should be reviewed monthly and updated as infrastructure changes.*
