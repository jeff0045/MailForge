# Technical Handover Document
## MailForge Enterprise Email Platform

**Document Version:** 1.0  
**Last Updated:** 2026-01-11  
**Classification:** Internal Technical Reference

---

## Table of Contents
1. [System Architecture](#1-system-architecture)
2. [Infrastructure Components](#2-infrastructure-components)
3. [Security Configuration](#3-security-configuration)
4. [Automated Workflows](#4-automated-workflows)
5. [API Reference](#5-api-reference)
6. [Database Schema](#6-database-schema)
7. [Monitoring & Alerting](#7-monitoring--alerting)
8. [Troubleshooting Guide](#8-troubleshooting-guide)
9. [Maintenance Procedures](#9-maintenance-procedures)

---

## 1. System Architecture

### High-Level Architecture
```
┌─────────────────────────────────────────────────────────────────┐
│                        REPLIT PLATFORM                          │
├─────────────────────────────────────────────────────────────────┤
│  ┌──────────────┐    ┌──────────────┐    ┌──────────────┐      │
│  │   React UI   │────│   Express    │────│  PostgreSQL  │      │
│  │   (Vite)     │    │   Server     │    │   (Neon)     │      │
│  └──────────────┘    └──────────────┘    └──────────────┘      │
│         │                    │                    │             │
│         └────────────────────┼────────────────────┘             │
│                              │                                   │
│  ┌───────────────────────────┴───────────────────────────┐     │
│  │                    SERVICES LAYER                      │     │
│  ├────────────┬────────────┬────────────┬────────────────┤     │
│  │ Warmup     │ DNS        │ DMARC      │ Alert          │     │
│  │ Scheduler  │ Monitor    │ Reports    │ System         │     │
│  ├────────────┼────────────┼────────────┼────────────────┤     │
│  │ Routing    │ Health     │ Prelaunch  │ Infrastructure │     │
│  │ Engine     │ Reports    │ Check      │ Verify         │     │
│  └────────────┴────────────┴────────────┴────────────────┘     │
└─────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────────┐
│                    EXTERNAL INTEGRATIONS                         │
├────────────────┬────────────────┬────────────────┬──────────────┤
│   Cloudflare   │   VPS SMTP     │   Slack/       │   IMAP       │
│   DNS API      │   (Postfix)    │   Discord      │   (DMARC)    │
└────────────────┴────────────────┴────────────────┴──────────────┘
```

### Technology Stack
| Layer | Technology | Version | Purpose |
|-------|------------|---------|---------|
| Frontend | React + Vite | 18.x | Admin dashboard |
| UI Components | shadcn/ui + Tailwind | Latest | Design system |
| State Management | TanStack Query | 5.x | Server state caching |
| Backend | Node.js + Express | 20.x | REST API server |
| ORM | Drizzle | Latest | Type-safe database access |
| Database | PostgreSQL (Neon) | 15.x | Persistent storage |
| Email | Postfix + OpenDKIM | Latest | SMTP delivery |

---

## 2. Infrastructure Components

### 2.1 Replit Environment
- **Platform:** Replit Deployments
- **Runtime:** Node.js 20 LTS
- **Port Binding:** 5000 (frontend + API)
- **Database:** Neon PostgreSQL (auto-provisioned)

### 2.2 VPS Mail Server
| Property | Value |
|----------|-------|
| Provider | Hostinger |
| Plan | KVM 2 |
| IP Address | 72.60.92.4 |
| IPv6 | 2a02:4780:28:57a5::1 |
| OS | Ubuntu 22.04 LTS |
| MTA | Postfix 3.6+ |
| DKIM | OpenDKIM (port 8891) |

### 2.3 DNS Configuration (Cloudflare)
| Domain | Zone ID | Status |
|--------|---------|--------|
| play-777-now.com | 2c5d55ac81301bf4b0c6e78ff312f9e4 | Active |

### Required DNS Records
```
# SPF
@    TXT   v=spf1 ip4:72.60.92.4 ip6:2a02:4780:28:57a5::1 ~all

# DKIM (2048-bit)
mail._domainkey    TXT   v=DKIM1; k=rsa; p=MIIBIjAN...

# DMARC
_dmarc    TXT   v=DMARC1; p=none; rua=mailto:dmarc@play-777-now.com

# PTR (configure via Hostinger)
72.60.92.4 → mail.play-777-now.com
```

---

## 3. Security Configuration

### 3.1 Authentication & Encryption
| Component | Standard | Implementation |
|-----------|----------|----------------|
| TLS | 1.2+ required | Enforced in all SMTP connections |
| DKIM | 2048-bit RSA | OpenDKIM on VPS |
| Session | Secure cookies | Express-session with PostgreSQL store |

### 3.2 Environment Secrets (Replit)
| Secret | Purpose | Required |
|--------|---------|----------|
| DATABASE_URL | PostgreSQL connection | Auto-configured |
| SESSION_SECRET | Express session encryption | Yes |
| DMARC_IMAP_HOST | DMARC mailbox server | For DMARC reports |
| DMARC_IMAP_USER | DMARC mailbox username | For DMARC reports |
| DMARC_IMAP_PASSWORD | DMARC mailbox password | For DMARC reports |
| ALERT_WEBHOOK_URL | Slack/Discord webhook | For alerting |
| ALERT_WEBHOOK_SECRET | Webhook HMAC key | Optional |

### 3.3 2026 Compliance Requirements
| Requirement | Threshold | Enforcement |
|-------------|-----------|-------------|
| Spam complaint rate | < 0.1% | Auto-pause warmup |
| Bounce rate | < 5% | Auto-slowdown |
| DKIM key strength | 2048-bit minimum | Pre-launch check |
| TLS version | 1.2+ | Connection-level |
| One-click unsubscribe | RFC 8058 | Header injection |
| Bulk sender threshold | 5,000/day | DMARC enforcement |

---

## 4. Automated Workflows

### 4.1 Warmup Scheduler
- **Schedule:** Continuous (domain-based)
- **Algorithm:** 8-week "Trust-First" progression
- **Auto-adjustments:** Pause/slowdown/speedup based on metrics

### 4.2 DMARC Report Fetcher
- **Schedule:** Daily at 04:00 UTC
- **Source:** Configured IMAP mailbox
- **Processing:** XML parsing with threat classification
- **Start command:** `POST /api/dmarc/scheduler/start`

### 4.3 Alert System
- **Triggers:** rDNS failure, TLS failure, blacklist, spam/bounce thresholds
- **Destinations:** Slack, Discord, or generic webhooks
- **Deduplication:** 1-hour window per alert type
- **Test endpoint:** `POST /api/alerts/test`

### 4.4 Daily Health Check (Recommended)
Set up external cron to call:
```bash
# Run pre-launch check for all domains
curl -X GET "https://your-app.replit.app/api/prelaunch/2"

# Generate health report
curl -X GET "https://your-app.replit.app/api/health-report"
```

---

## 5. API Reference

### Core Management
| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/dashboard/stats` | GET | Dashboard statistics |
| `/api/nodes` | GET/POST | SMTP node management |
| `/api/domains` | GET/POST | Sending domain management |
| `/api/campaigns` | GET/POST | Campaign management |
| `/api/templates` | GET/POST | Email template management |

### DNS & Verification
| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/domains/:id/dns/verify` | GET | Verify DNS records |
| `/api/domains/:id/dns/setup` | POST | Auto-configure via Cloudflare |
| `/api/dns/dkim/:domain/:selector` | GET | Multi-resolver DKIM check |
| `/api/prelaunch/:domainId` | GET | Full pre-launch checklist |

### Infrastructure
| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/infrastructure/rdns/:ip` | GET | Verify PTR record |
| `/api/infrastructure/tls/:host` | GET | Verify SMTP TLS |
| `/api/infrastructure/verify/:nodeId` | GET | Full node verification |

### Monitoring
| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/health-report` | GET | JSON health report |
| `/api/health-report/html` | GET | HTML health report |
| `/api/alerts` | GET | Recent alerts |
| `/api/alerts/test` | POST | Test webhook |
| `/api/dmarc/summary` | GET | DMARC statistics |

---

## 6. Database Schema

### Core Tables
| Table | Purpose | Key Fields |
|-------|---------|------------|
| users | Admin accounts | id, email, password_hash |
| api_keys | API authentication | id, key_hash, permissions |
| nodes | SMTP workers | id, host, port, type, limits |
| sending_domains | Email domains | id, domain, warmup_status, dns_status |

### Campaign Tables
| Table | Purpose | Key Fields |
|-------|---------|------------|
| campaigns | Email campaigns | id, name, status, metrics |
| templates | Email templates | id, name, html, subject |
| send_queue | Pending emails | id, contact_id, status, scheduled_at |

### Contact Tables
| Table | Purpose | Key Fields |
|-------|---------|------------|
| contacts | Recipient records | id, email, status, engagement_score |
| lists | Contact groups | id, name, contact_count |
| segments | Dynamic filters | id, name, conditions |

### Tracking Tables
| Table | Purpose | Key Fields |
|-------|---------|------------|
| events | Email events | id, type, timestamp, metadata |
| suppression | Blocked emails | id, email, reason, created_at |

---

## 7. Monitoring & Alerting

### Key Metrics to Monitor
| Metric | Warning | Critical | Action |
|--------|---------|----------|--------|
| Spam rate | > 0.05% | > 0.1% | Pause sending |
| Bounce rate | > 3% | > 5% | Clean list |
| Open rate | < 15% | < 10% | Review content |
| Blacklist | Any | Spamhaus | Request delisting |

### Alert Webhook Payload (Slack)
```json
{
  "text": ":rotating_light: *CRITICAL: Spam Threshold Exceeded*",
  "blocks": [
    { "type": "header", "text": { "type": "plain_text", "text": "Spam Threshold Exceeded" }},
    { "type": "section", "fields": [
      { "type": "mrkdwn", "text": "*Severity:*\nCRITICAL" },
      { "type": "mrkdwn", "text": "*Time:*\n2026-01-11T04:00:00Z" }
    ]},
    { "type": "section", "text": { "type": "mrkdwn", "text": "*Details:*\nDomain play-777-now.com has 0.12% complaint rate" }}
  ]
}
```

### External Monitoring (Recommended)
- **Google Postmaster Tools:** Domain reputation
- **MXToolbox:** Blacklist monitoring
- **Uptime Robot:** API health checks

---

## 8. Troubleshooting Guide

### Common Issues

#### Emails Going to Spam
1. Check SPF/DKIM/DMARC alignment: `GET /api/domains/:id/dns/verify`
2. Verify PTR record: `GET /api/infrastructure/rdns/72.60.92.4`
3. Check blacklists: `GET /api/reputation/scan`
4. Review engagement rates in dashboard

#### TLS Connection Failures
1. Verify server supports STARTTLS: `GET /api/infrastructure/tls/mail.play-777-now.com`
2. Check certificate expiry
3. Ensure port 587 is open on VPS firewall

#### High Bounce Rate
1. Pause warmup immediately
2. Export bounced contacts from suppression list
3. Clean contact list before resuming
4. Resume warmup (drops back 3 days)

#### DMARC Reports Not Arriving
1. Check IMAP credentials: `GET /api/dmarc/status`
2. Verify scheduler is running
3. Check DMARC RUA record points to correct mailbox
4. Manual fetch: `POST /api/dmarc/fetch`

---

## 9. Maintenance Procedures

### Domain Checker (Pre-Purchase)
Before purchasing any domain for email sending, use the Domain Checker to:
1. **Blacklist Screening:** Checks Spamhaus DBL, SURBL, URIBL, Spamcop, Barracuda
2. **DNS Analysis:** Examines existing SPF, DKIM, DMARC, MX records
3. **History Evaluation:** Detects spam-associated keywords and suspicious TLDs
4. **Readiness Scoring:** 0-100 score with weighted factors (40% blacklist, 25% DNS, 25% history, 10% TLD)

Risk levels: Low (85+), Medium (60-84), High (30-59), Critical (0-29)

---

### Daily Tasks (Automated)
- DMARC report fetch (04:00 UTC)
- Warmup limit adjustments
- Alert monitoring

### Weekly Tasks
- [ ] Review health report
- [ ] Check domain reputation in Google Postmaster
- [ ] Verify no blacklist entries
- [ ] Review bounce/complaint trends

### Monthly Tasks
- [ ] Rotate API keys if needed
- [ ] Update MASTER_PLAN.md with any changes
- [ ] Review and clean suppression list
- [ ] Check SSL certificate expiry

### Quarterly Tasks
- [ ] Review warmup schedule effectiveness
- [ ] Audit DMARC policy progression
- [ ] Consider upgrading DMARC from `none` to `quarantine` to `reject`
- [ ] Performance optimization review

---

## Emergency Contacts

| Role | Responsibility |
|------|----------------|
| Platform Admin | Replit deployment issues |
| VPS Admin | Hostinger/Postfix issues |
| DNS Admin | Cloudflare configuration |
| Deliverability | Spam/reputation issues |

---

*This document should be updated whenever infrastructure changes are made.*
