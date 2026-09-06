# Enterprise Email Platform - Design Guidelines

## Design Approach
**System**: Linear-inspired dashboard architecture with Material Design principles for data-dense enterprise applications. Drawing from modern developer tools like Vercel Dashboard and Stripe's clarity-focused approach, optimized for technical users managing complex email infrastructure.

## Core Design Principles
1. **Information Hierarchy**: Dense data presented with exceptional clarity
2. **Scan-ability**: Quick identification of status, alerts, and key metrics
3. **Efficiency**: Minimize clicks for common workflows
4. **Consistency**: Unified patterns across all modules

---

## Typography

**Font Family**: Inter (primary), JetBrains Mono (code/technical data)

**Scale**:
- Page Titles: text-2xl font-semibold
- Section Headers: text-lg font-medium  
- Body/Labels: text-sm font-normal
- Table Data: text-sm font-normal
- Code/IDs: text-xs font-mono
- Help Text: text-xs

---

## Layout System

**Spacing Primitives**: Use Tailwind units of **2, 4, 6, 8, 12, 16**
- Component padding: p-4, p-6
- Section spacing: space-y-6, space-y-8
- Card interiors: p-6
- Tight groupings: gap-2, gap-4

**Grid Structure**:
- Main container: max-w-7xl mx-auto px-4
- Sidebar: w-64 fixed
- Content area: ml-64 (when sidebar present)
- Cards: grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6

---

## Navigation Architecture

**Two-Tier Navigation**:

1. **Top Bar** (h-16, fixed):
   - Logo/brand (left)
   - Global search (center-left)
   - User menu, notifications (right)

2. **Left Sidebar** (w-64, fixed, scrollable):
   - Grouped sections with icons:
     - Dashboard (home, analytics)
     - Sending (campaigns, templates, queue)
     - Infrastructure (nodes, domains, IP pools)
     - Contacts (lists, segments, suppression)
     - Monitoring (events, logs, health)
     - Settings (users, API keys, integrations)

**Mobile**: Collapsible hamburger menu, top bar remains

---

## Component Library

### Status Badges
- Pill-shaped, uppercase text-xs font-medium
- Variants: success, warning, error, info, neutral
- Examples: "ACTIVE", "WARMING", "PAUSED", "FAILED"

### Data Tables
- Sticky header (top-0 sticky)
- Alternating row treatment (hover states)
- Sortable columns (icons)
- Inline actions (right-aligned)
- Pagination controls (bottom)
- Empty states with illustrations/icons

### Metric Cards
- Grid layout for dashboard overview
- Large number display (text-3xl font-bold)
- Label below (text-sm)
- Trend indicators (arrows, percentages)
- Sparkline charts where relevant

### Form Patterns
- Stacked labels (text-sm font-medium mb-2)
- Full-width inputs with consistent height (h-10)
- Helper text below inputs (text-xs)
- Validation states (border treatment)
- Multi-step forms use progress indicator

### Charts & Visualizations
- Use Chart.js or Recharts
- Time-series for send volume, events
- Donut charts for status breakdowns
- Bar charts for domain performance comparison
- Real-time updating where applicable

### Modal Workflows
- Center-screen overlay (max-w-2xl)
- Complex actions (create campaign, configure node)
- Multi-step with progress
- Clear primary/secondary actions

### Alerts & Notifications
- Toast notifications (top-right)
- Inline alerts within sections
- Critical warnings prominent but not blocking

---

## Key Dashboard Sections

### 1. Overview Dashboard
- Metric cards grid (4 columns): Emails Sent Today, Delivery Rate, Open Rate, Active Campaigns
- Send volume chart (last 30 days)
- Recent activity feed
- Domain health status table

### 2. Node Management
- Table view: Name, Type, Status, Throughput (hourly/daily), Health
- Quick actions: Pause, Test, Configure
- Detail modal: Connection settings, rate limits, logs

### 3. Domain Management  
- Table: Domain, Node, Warmup Status, Daily Sent/Limit, Engagement Score
- DKIM/SPF/DMARC verification status indicators
- Warmup progress bars

### 4. Campaign Creation
- Multi-step form (4 steps):
  1. Details (name, subject, from)
  2. Template selection
  3. Segment/list targeting
  4. Schedule & review
- Live preview pane (side-by-side on desktop)

### 5. Send Queue Monitor
- Real-time table with auto-refresh
- Filters: Status, Campaign, Domain, Time range
- Bulk actions: Pause, Cancel, Retry

### 6. Events/Analytics
- Filterable event stream
- Metrics by campaign, domain, provider
- Export functionality

---

## Responsive Breakpoints
- Mobile: Stack all multi-column layouts to single column
- Tablet (md:): 2-column grids, collapsible sidebar
- Desktop (lg:): Full 3-4 column layouts, persistent sidebar

---

## Accessibility
- Semantic HTML throughout
- ARIA labels for icon-only buttons
- Keyboard navigation for all interactions
- Focus visible states (ring-2)
- Form validation with clear error messages

---

## Special Components

**Code Blocks**: For API keys, webhook URLs
- Background treatment, rounded corners (rounded-md)
- Monospace font (font-mono text-xs)
- Copy-to-clipboard button

**Empty States**: Centered content with icon, helpful text, primary action

**Loading States**: Skeleton screens for tables, shimmer effect

**No Animations**: Keep interface snappy and professional - minimal motion except for necessary feedback (success confirmations, loading spinners)