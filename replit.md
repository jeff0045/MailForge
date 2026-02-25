# MailForge - Enterprise Email Delivery Platform

## Overview
MailForge is an enterprise email delivery platform for high-volume email sending. It provides multi-provider support, automated domain warmup compliant with 2026 bulk sender guidelines, advanced campaign management, and sophisticated contact segmentation. The platform aims to be a reliable, scalable, and intelligent solution for businesses requiring extensive control over email deliverability and sender reputation.

## User Preferences
I prefer detailed explanations.
Do not make changes to the folder `client/src/components/ui/`.
Do not make changes to the file `client/src/lib/utils.ts`.
I want iterative development with clear communication before major changes.

## System Architecture

### UI/UX Decisions
The platform features a Linear-inspired admin dashboard across 13 frontend pages, built with reusable `shadcn/ui` components. It uses Inter + JetBrains Mono typography and a token-based color scheme supporting light/dark modes.

### Technical Implementations
-   **Multi-Brand Architecture**: Supports multi-tenancy with brand-scoped contacts, campaigns, templates, and suppressions.
-   **Multi-Provider Support**: Integrates with various email providers (SMTP, SES, Mailgun) for redundancy and optimized delivery.
-   **Domain & Node Warmup Automation**: Implements a 60-day, 2026 Google/Yahoo-compliant domain warmup schedule with auto-adjustment. VPS/SMTP nodes use send-count based warmup progression.
-   **Campaign Management**: Features multi-node rotation, warmup-aware queue processing, smart routing with priority failover, provider diversity, and domain rotation.
-   **Suppression Management**: Enforces a Global Suppression List (GSL), domain-level suppression, smart SMTP error classification, and brand-specific unsubscribes.
-   **Reputation Management**: Includes IP reputation monitoring, blacklist auto-drain for VPS nodes, and pre-purchase domain health checks.
-   **Infrastructure Verification**: Comprehensive checks for DNS records (SPF, DKIM, DMARC), rDNS/PTR, TLS, and one-click unsubscribe compliance.
-   **DMARC Report Automation**: Fetches and analyzes DMARC aggregate reports.
-   **Alert System**: Provides critical alerts and audit logging with webhook integration for Slack/Discord.
-   **Daily Audit System**: Automated pre-flight health checks for large campaigns, validating engine integrity, brand assets, rendering, database connectivity, unsubscribe systems, and sending infrastructure.
-   **Per-Brand Unsubscribe System**: Allows contacts to opt-out from specific brands independently.
-   **Enterprise Email Tracking**: Pixel-based open/click tracking with URL redirect, supporting campaign/brand analytics and automatic lead scoring.
-   **Contact Import System**: Brand-isolated smart imports with pre-flight validation and source tracking.
-   **Template Management**: Supports ZIP import/export of templates (master_blueprint.html + translations.json), enabling multi-language preview and pre-flight testing across multiple languages.
-   **Universal Injection Engine**: Enterprise-grade template rendering engine handling contact variables, brand assets, translations with language fallback, HTML component injection, and promo codes.
-   **Render Preview System**: Pre-flight validation feature rendering templates with the Universal Injection Engine, showing pass/fail checks for all placeholder types.
-   **Financial Segmentation System**: Supports revenue-driven targeting via automated financial segmentation (Lead, Depositor, VIP, BonusHunter).
-   **Brand Performance Analytics**: Provides reports with key metrics and re-engagement triggers.
-   **Promotion Shield System**: Blocks BonusHunters from receiving promotional campaign emails.
-   **Auto-Pilot Safety System**: Enterprise-grade preflight checks, including disabled send buttons until health checks pass, pilot runs, and checkpoint recovery for campaigns.
-   **System Health Dashboard**: Real-time preflight diagnostics for campaign readiness, with Deliverability Intelligence tabs.
-   **ISP Throttle Manager**: Per-ISP rate limiting with 2026-compliant limits, exponential backoff, and per-node concurrent connection tracking.
-   **Bounce Classifier**: 10-category bounce taxonomy with 40+ patterns, including 2026 Microsoft non-compliance and ISP-specific error codes.
-   **Cold Start Baseline Recorder**: 24-hour reputation monitoring for new nodes with hourly snapshots, per-ISP health scoring, and automated recommendations.
-   **SMTP Connection Pool Manager**: Connection pooling per node with TTL-based eviction, idle timeout, health checks, and error-based auto-eviction.
-   **Node Health Monitor**: Real-time RTT tracking, blacklist checks, and deliverability reports per sending node.
-   **Brain→MailForge Delivery Contract (API v1)**: Endpoints (`/api/v1/deliver`, `/api/v1/deliver/batch`) accept pre-rendered HTML from the Brain application for delivery, featuring engagement-ordered queue processing and ISP-interleaved parallel batch processing.
-   **Capacity Planning API (`/api/v1/capacity`)**: Provides real-time node-level daily limits, warmup state assessment, readiness scoring, and bounce rate health metrics.
-   **Stress Simulation (`/api/v1/test/stress-simulation`)**: Supports realistic ISP distribution testing, rate-limit validation, and detailed per-ISP breakdown reporting.
-   **Weekly Brand Health & Conversion Report**: Tracks brand performance metrics.
-   **NGR Profitability Heatmap**: Real-time visualization of brand profitability.
-   **VIP Retention Alert System**: Automated loyalty checks.
-   **FTD Golden Hour 7-Day Welcome Automation**: Automated welcome sequence for new first-time depositors.
-   **Dynamic Segment Controller**: Live query-based segmentation evaluated in real-time.
-   **Escalation Lifecycle Engine**: Enterprise-grade automated offer escalation with two lifecycle types (No-Deposit, FTD), stop-loss interceptors, and affiliate ROI protection.

### System Design Choices
The system is designed for high-throughput email sending, processing hundreds of thousands daily, with smart failover, node cooloff periods, and engagement-based auto-pause features. The architecture is modular with `client/`, `server/`, and `shared/` directories.

## External Dependencies

-   **Database**: PostgreSQL (Neon Serverless)
-   **Email Service Providers**: Amazon SES, Mailgun, Generic SMTP providers
-   **DNS Management**: Cloudflare API for automated DNS record setup and verification
-   **Webhook Integrations**: Custom webhooks for generic suppression, Amazon SES SNS, and Mailgun event notifications
-   **Monitoring**: Integrated checks against global DNS resolvers and blacklists for domain and IP reputation.
-   **Hostinger API**: Automated IP purchasing and PTR record management for VPS scaling.