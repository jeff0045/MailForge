import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { PageHeader } from "@/components/page-header";
import { MetricCard } from "@/components/metric-card";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { StatusBadge } from "@/components/status-badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Calendar } from "@/components/ui/calendar";
import { format, subDays, startOfDay, endOfDay, startOfWeek, startOfMonth } from "date-fns";
import {
  Mail,
  CheckCircle,
  MousePointerClick,
  AlertTriangle,
  Server,
  Globe,
  Clock,
  Users,
  Building2,
  Rocket,
  Shield,
  Target,
  XCircle,
  TrendingUp,
  CalendarIcon,
} from "lucide-react";
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  BarChart,
  Bar,
} from "recharts";
import type { DashboardStats, Node, SendingDomain, Campaign, Event, Contact, Brand } from "@shared/schema";
import {
  PieChart,
  Pie,
  Cell,
} from "recharts";

interface ContactHealthStats {
  active: number;
  inactive: number;
  blacklisted: number;
  other: number;
  total: number;
  percentages: {
    active: number;
    inactive: number;
    blacklisted: number;
    other: number;
  };
}

interface BrandAnalytics {
  brandId: number;
  brandName: string;
  totalUsers: number;
  leads: number;
  depositors: number;
  vips: number;
  bonusHunters: number;
  inactiveUsers: number;
  atRiskVips: number;
  totalRevenue: string;
  totalBonuses: string;
  totalCashback: string;
  netGamingRevenue: string;
  revenuePerUser: string;
  ngrPerUser: string;
  conversionRate: string;
}

interface TrendData {
  date: string;
  sent: number;
  delivered: number;
  opened: number;
}

interface GoldenPathFunnel {
  registrations: number;
  ftd: number;
  secondDeposit: number;
  thirdDeposit: number;
  vip: number;
  bonusHunters: number;
  conversionRates: {
    regToFtd: number;
    ftdToSecond: number;
    secondToThird: number;
    ftdToVip: number;
  };
}

interface ChecklistItem {
  passed: boolean;
  action: string;
  [key: string]: unknown;
}

interface BrandLaunchChecklist {
  brandId: number | string;
  allChecksPassed: boolean;
  readyForLaunch: boolean;
  checklist: {
    promotionShield: ChecklistItem & { totalBonusHunters: number; blockedBonusHunters: number };
    ipWarmupCompliance: ChecklistItem & { activeNodes: number };
    lifecycleActivation: ChecklistItem & { eligibleContacts: number; skippedContacts: number };
    timezonePopulation: ChecklistItem & { withTimezone: number; totalContacts: number; coverage: number };
    domainHealth: ChecklistItem & { healthyDomains: number; totalDomains: number };
    volumeScheduling: ChecklistItem & { activeCampaigns: number };
  };
}

type DatePreset = "today" | "yesterday" | "last7days" | "last30days" | "thisWeek" | "thisMonth" | "allTime" | "custom";

interface StatsWithTrends extends DashboardStats {
  trends: {
    deliveryTrend: number;
    openTrend: number;
    bounceTrend: number;
    sentTrend: number;
  };
}

export default function DashboardPage() {
  const [selectedBrandId, setSelectedBrandId] = useState<string>("all");
  const [datePreset, setDatePreset] = useState<DatePreset>("last7days");
  const [customDateRange, setCustomDateRange] = useState<{start: Date | undefined; end: Date | undefined}>({
    start: undefined,
    end: undefined,
  });
  const [isDatePopoverOpen, setIsDatePopoverOpen] = useState(false);

  const getDateRange = () => {
    const now = new Date();
    switch (datePreset) {
      case "today":
        return { startDate: startOfDay(now), endDate: endOfDay(now) };
      case "yesterday":
        const yesterday = subDays(now, 1);
        return { startDate: startOfDay(yesterday), endDate: endOfDay(yesterday) };
      case "last7days":
        return { startDate: startOfDay(subDays(now, 7)), endDate: endOfDay(now) };
      case "last30days":
        return { startDate: startOfDay(subDays(now, 30)), endDate: endOfDay(now) };
      case "thisWeek":
        return { startDate: startOfWeek(now, { weekStartsOn: 1 }), endDate: endOfDay(now) };
      case "thisMonth":
        return { startDate: startOfMonth(now), endDate: endOfDay(now) };
      case "allTime":
        return { startDate: undefined, endDate: undefined };
      case "custom":
        return { startDate: customDateRange.start, endDate: customDateRange.end };
      default:
        return { startDate: startOfDay(subDays(now, 7)), endDate: endOfDay(now) };
    }
  };

  const dateRange = getDateRange();

  const { data: brands } = useQuery<Brand[]>({
    queryKey: ["/api/brands"],
  });

  const buildStatsUrl = () => {
    const params = new URLSearchParams();
    if (dateRange.startDate) params.set("startDate", dateRange.startDate.toISOString());
    if (dateRange.endDate) params.set("endDate", dateRange.endDate.toISOString());
    if (selectedBrandId !== "all") params.set("brandId", selectedBrandId);
    return `/api/dashboard/stats?${params.toString()}`;
  };

  const { data: stats, isLoading: statsLoading, isError: statsError, error: statsErrorObj } = useQuery<StatsWithTrends>({
    queryKey: [buildStatsUrl()],
    retry: 1,
  });

  const { data: trends, isLoading: trendsLoading } = useQuery<TrendData[]>({
    queryKey: ["/api/dashboard/trends"],
    retry: 1,
  });

  const { data: nodes } = useQuery<Node[]>({
    queryKey: ["/api/nodes"],
  });

  const { data: domains } = useQuery<SendingDomain[]>({
    queryKey: ["/api/domains"],
  });

  const { data: recentCampaigns } = useQuery<Campaign[]>({
    queryKey: ["/api/campaigns"],
  });

  const { data: recentEvents } = useQuery<Event[]>({
    queryKey: ["/api/events"],
  });

  const { data: contactHealth } = useQuery<ContactHealthStats>({
    queryKey: ["/api/contacts/health"],
  });

  const { data: leaderboard } = useQuery<Contact[]>({
    queryKey: ["/api/contacts/leaderboard"],
  });

  const { data: brandAnalytics } = useQuery<BrandAnalytics[]>({
    queryKey: ["/api/brands/analytics"],
  });

  const goldenPathUrl = selectedBrandId !== "all" 
    ? `/api/analytics/golden-path?brandId=${selectedBrandId}`
    : "/api/analytics/golden-path";
  const { data: goldenPath } = useQuery<GoldenPathFunnel>({
    queryKey: [goldenPathUrl],
  });

  const launchChecklistUrl = selectedBrandId !== "all"
    ? `/api/brand-launch-checklist?brandId=${selectedBrandId}`
    : "/api/brand-launch-checklist";
  const { data: launchChecklist } = useQuery<BrandLaunchChecklist>({
    queryKey: [launchChecklistUrl],
  });

  const activeNodes = nodes?.filter((n) => n.status === "active").length || 0;
  const warmingDomains = domains?.filter((d) => d.warmupStatus === "warming").length || 0;

  const filteredCampaigns = selectedBrandId === "all" 
    ? recentCampaigns 
    : recentCampaigns?.filter(c => c.brandId === parseInt(selectedBrandId));

  const selectedBrand = selectedBrandId !== "all" 
    ? brands?.find(b => b.id === parseInt(selectedBrandId)) 
    : null;

  // Surface API failures instead of silently rendering zeros via `?? 0`.
  // A 401 here almost always means the session cookie didn't ride along
  // (cross-site fetch in dev) — the banner makes this debuggable in seconds
  // instead of the previous "everything is 0" mystery.
  const statsErrMsg = statsError
    ? (statsErrorObj instanceof Error ? statsErrorObj.message : "Unknown error")
    : null;

  return (
    <div className="space-y-6 p-6">
      {statsErrMsg && (
        <div
          className="flex items-start gap-3 rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm"
          data-testid="banner-stats-error"
        >
          <AlertTriangle className="mt-0.5 h-5 w-5 flex-shrink-0 text-destructive" />
          <div className="flex-1">
            <p className="font-medium text-destructive">Dashboard data failed to load</p>
            <p className="mt-1 text-muted-foreground" data-testid="text-stats-error-detail">
              {statsErrMsg.includes("401") || statsErrMsg.toLowerCase().includes("unauthorized")
                ? "Your session is not being recognized by the API. Try logging out and back in."
                : statsErrMsg}
            </p>
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <PageHeader
          title="Dashboard"
          description={selectedBrand 
            ? `Viewing metrics for ${selectedBrand.name}` 
            : "Overview of your email delivery platform"}
        />
        <div className="flex items-center gap-3 flex-wrap">
          <div className="flex items-center gap-2">
            <CalendarIcon className="h-4 w-4 text-muted-foreground" />
            <Select 
              value={datePreset} 
              onValueChange={(v) => setDatePreset(v as DatePreset)}
            >
              <SelectTrigger className="w-40" data-testid="select-date-filter">
                <SelectValue placeholder="Date range" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="today" data-testid="option-date-today">Today</SelectItem>
                <SelectItem value="yesterday" data-testid="option-date-yesterday">Yesterday</SelectItem>
                <SelectItem value="last7days" data-testid="option-date-7days">Last 7 Days</SelectItem>
                <SelectItem value="last30days" data-testid="option-date-30days">Last 30 Days</SelectItem>
                <SelectItem value="thisWeek" data-testid="option-date-week">This Week</SelectItem>
                <SelectItem value="thisMonth" data-testid="option-date-month">This Month</SelectItem>
                <SelectItem value="allTime" data-testid="option-date-all">All Time</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="flex items-center gap-2">
            <Building2 className="h-4 w-4 text-muted-foreground" />
            <Select 
              value={selectedBrandId} 
              onValueChange={setSelectedBrandId}
            >
              <SelectTrigger className="w-48" data-testid="select-brand-filter">
                <SelectValue placeholder="Select brand" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all" data-testid="option-brand-all">All Brands</SelectItem>
                {brands?.map((brand) => (
                  <SelectItem 
                    key={brand.id} 
                    value={String(brand.id)}
                    data-testid={`option-brand-${brand.id}`}
                  >
                    {brand.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {statsLoading ? (
          Array.from({ length: 4 }).map((_, i) => (
            <Card key={i}>
              <CardContent className="p-6">
                <Skeleton className="h-4 w-24 mb-2" />
                <Skeleton className="h-8 w-32" />
              </CardContent>
            </Card>
          ))
        ) : (
          <>
            <MetricCard
              title="Emails Sent"
              value={stats?.emailsSentThisWeek || 0}
              trend={stats?.trends ? { 
                value: Math.abs(stats.trends.sentTrend), 
                direction: stats.trends.sentTrend >= 0 ? "up" : "down" 
              } : undefined}
              icon={<Mail className="h-5 w-5" />}
            />
            <MetricCard
              title="Delivery Rate"
              value={`${(stats?.deliveryRate ?? 0).toFixed(1)}%`}
              trend={stats?.trends ? { 
                value: Math.abs(stats.trends.deliveryTrend), 
                direction: stats.trends.deliveryTrend >= 0 ? "up" : "down" 
              } : undefined}
              icon={<CheckCircle className="h-5 w-5" />}
            />
            <MetricCard
              title="Open Rate"
              value={`${(stats?.openRate ?? 0).toFixed(1)}%`}
              trend={stats?.trends ? { 
                value: Math.abs(stats.trends.openTrend), 
                direction: stats.trends.openTrend >= 0 ? "up" : "down" 
              } : undefined}
              icon={<MousePointerClick className="h-5 w-5" />}
            />
            <MetricCard
              title="Bounce Rate"
              value={`${(stats?.bounceRate ?? 0).toFixed(1)}%`}
              trend={stats?.trends ? { 
                value: Math.abs(stats.trends.bounceTrend), 
                direction: stats.trends.bounceTrend <= 0 ? "up" : "down" 
              } : undefined}
              icon={<AlertTriangle className="h-5 w-5" />}
            />
          </>
        )}
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2 overflow-visible">
          <CardHeader className="flex flex-row items-center justify-between gap-4 pb-2">
            <CardTitle className="text-base font-medium">Email Volume (Last 7 Days)</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="h-[300px]">
              {trendsLoading ? (
                <div className="flex h-full items-center justify-center">
                  <Skeleton className="h-full w-full" />
                </div>
              ) : (
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={trends || []}>
                    <defs>
                      <linearGradient id="sentGradient" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="hsl(var(--chart-1))" stopOpacity={0.3} />
                        <stop offset="95%" stopColor="hsl(var(--chart-1))" stopOpacity={0} />
                      </linearGradient>
                      <linearGradient id="deliveredGradient" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="hsl(var(--chart-3))" stopOpacity={0.3} />
                        <stop offset="95%" stopColor="hsl(var(--chart-3))" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
                    <XAxis
                      dataKey="date"
                      tick={{ fontSize: 12 }}
                      tickLine={false}
                      axisLine={false}
                      className="text-muted-foreground"
                    />
                    <YAxis
                      tick={{ fontSize: 12 }}
                      tickLine={false}
                      axisLine={false}
                      className="text-muted-foreground"
                      tickFormatter={(value) => value > 0 ? `${(value / 1000).toFixed(0)}k` : '0'}
                    />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: "hsl(var(--popover))",
                        border: "1px solid hsl(var(--border))",
                        borderRadius: "0.375rem",
                        fontSize: "12px",
                      }}
                    />
                    <Area
                      type="monotone"
                      dataKey="sent"
                      stroke="hsl(var(--chart-1))"
                      fill="url(#sentGradient)"
                      strokeWidth={2}
                      name="Sent"
                    />
                    <Area
                      type="monotone"
                      dataKey="delivered"
                      stroke="hsl(var(--chart-3))"
                      fill="url(#deliveredGradient)"
                      strokeWidth={2}
                      name="Delivered"
                    />
                  </AreaChart>
                </ResponsiveContainer>
              )}
            </div>
          </CardContent>
        </Card>

        <Card className="overflow-visible">
          <CardHeader className="pb-2">
            <CardTitle className="text-base font-medium">Infrastructure Status</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center justify-between p-3 rounded-md bg-muted/50">
              <div className="flex items-center gap-3">
                <Server className="h-4 w-4 text-muted-foreground" />
                <span className="text-sm font-medium">Active Nodes</span>
              </div>
              <span className="text-lg font-semibold" data-testid="text-active-nodes">{activeNodes}</span>
            </div>
            <div className="flex items-center justify-between p-3 rounded-md bg-muted/50">
              <div className="flex items-center gap-3">
                <Globe className="h-4 w-4 text-muted-foreground" />
                <span className="text-sm font-medium">Warming Domains</span>
              </div>
              <span className="text-lg font-semibold" data-testid="text-warming-domains">{warmingDomains}</span>
            </div>
            <div className="flex items-center justify-between p-3 rounded-md bg-muted/50">
              <div className="flex items-center gap-3">
                <Clock className="h-4 w-4 text-muted-foreground" />
                <span className="text-sm font-medium">Queued Emails</span>
              </div>
              <span className="text-lg font-semibold" data-testid="text-queued-emails">{stats?.queuedEmails || 0}</span>
            </div>
            <div className="flex items-center justify-between p-3 rounded-md bg-muted/50">
              <div className="flex items-center gap-3">
                <Users className="h-4 w-4 text-muted-foreground" />
                <span className="text-sm font-medium">Suppressed</span>
              </div>
              <span className="text-lg font-semibold" data-testid="text-suppressed">{stats?.suppressedContacts || 0}</span>
            </div>
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card className="overflow-visible">
          <CardHeader className="flex flex-row items-center justify-between gap-4 pb-2">
            <CardTitle className="text-base font-medium">Recent Campaigns</CardTitle>
          </CardHeader>
          <CardContent>
            {!filteredCampaigns || filteredCampaigns.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-8 text-center">
                <Mail className="h-8 w-8 text-muted-foreground" />
                <p className="mt-2 text-sm text-muted-foreground">
                  {selectedBrandId !== "all" 
                    ? `No campaigns for ${selectedBrand?.name || "this brand"}` 
                    : "No campaigns yet"}
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {filteredCampaigns.slice(0, 5).map((campaign) => (
                  <div
                    key={campaign.id}
                    className="flex items-center justify-between gap-4 p-3 rounded-md bg-muted/30 hover-elevate"
                    data-testid={`card-campaign-${campaign.id}`}
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium truncate">{campaign.name}</p>
                      <p className="text-xs text-muted-foreground">{campaign.subject}</p>
                    </div>
                    <StatusBadge status={campaign.status} />
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="overflow-visible">
          <CardHeader className="flex flex-row items-center justify-between gap-4 pb-2">
            <CardTitle className="text-base font-medium">Recent Events</CardTitle>
          </CardHeader>
          <CardContent>
            {!recentEvents || recentEvents.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-8 text-center">
                <Clock className="h-8 w-8 text-muted-foreground" />
                <p className="mt-2 text-sm text-muted-foreground">No events yet</p>
              </div>
            ) : (
              <div className="space-y-2">
                {recentEvents.slice(0, 8).map((event) => (
                  <div
                    key={event.id}
                    className="flex items-center justify-between gap-4 py-2 border-b border-border last:border-0"
                    data-testid={`row-event-${event.id}`}
                  >
                    <div className="flex items-center gap-3">
                      <StatusBadge status={event.eventType} />
                      <span className="text-xs text-muted-foreground font-mono">
                        {event.provider || "system"}
                      </span>
                    </div>
                    <span className="text-xs text-muted-foreground">
                      {new Date(event.timestamp).toLocaleTimeString()}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      <Card className="overflow-visible">
        <CardHeader className="flex flex-row items-center justify-between gap-4 pb-2">
          <CardTitle className="text-base font-medium">Domain Performance</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="h-[200px]">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={domains?.slice(0, 6) || []}>
                <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
                <XAxis
                  dataKey="domain"
                  tick={{ fontSize: 11 }}
                  tickLine={false}
                  axisLine={false}
                  className="text-muted-foreground"
                />
                <YAxis
                  tick={{ fontSize: 12 }}
                  tickLine={false}
                  axisLine={false}
                  className="text-muted-foreground"
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: "hsl(var(--popover))",
                    border: "1px solid hsl(var(--border))",
                    borderRadius: "0.375rem",
                    fontSize: "12px",
                  }}
                />
                <Bar dataKey="sentToday" fill="hsl(var(--chart-1))" radius={[4, 4, 0, 0]} name="Sent Today" />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </CardContent>
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card className="overflow-visible">
          <CardHeader className="flex flex-row items-center justify-between gap-4 pb-2">
            <CardTitle className="text-base font-medium">Contact Health</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex items-center gap-6">
              <div className="h-[150px] w-[150px]">
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie
                      data={[
                        { name: "Active", value: contactHealth?.active || 0, color: "hsl(var(--chart-2))" },
                        { name: "Inactive", value: contactHealth?.inactive || 0, color: "hsl(var(--chart-3))" },
                        { name: "Blacklisted", value: contactHealth?.blacklisted || 0, color: "hsl(var(--destructive))" },
                        { name: "Other", value: contactHealth?.other || 0, color: "hsl(var(--muted))" },
                      ].filter(d => d.value > 0)}
                      cx="50%"
                      cy="50%"
                      innerRadius={40}
                      outerRadius={60}
                      paddingAngle={2}
                      dataKey="value"
                    >
                      {[
                        { name: "Active", value: contactHealth?.active || 0, color: "hsl(var(--chart-2))" },
                        { name: "Inactive", value: contactHealth?.inactive || 0, color: "hsl(var(--chart-3))" },
                        { name: "Blacklisted", value: contactHealth?.blacklisted || 0, color: "hsl(var(--destructive))" },
                        { name: "Other", value: contactHealth?.other || 0, color: "hsl(var(--muted))" },
                      ].filter(d => d.value > 0).map((entry, index) => (
                        <Cell key={`cell-${index}`} fill={entry.color} />
                      ))}
                    </Pie>
                  </PieChart>
                </ResponsiveContainer>
              </div>
              <div className="flex-1 space-y-2">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <div className="h-3 w-3 rounded-full" style={{ backgroundColor: "hsl(var(--chart-2))" }} />
                    <span className="text-sm">Active</span>
                  </div>
                  <span className="text-sm font-medium" data-testid="text-health-active">{contactHealth?.percentages?.active || 0}%</span>
                </div>
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <div className="h-3 w-3 rounded-full" style={{ backgroundColor: "hsl(var(--chart-3))" }} />
                    <span className="text-sm">Inactive</span>
                  </div>
                  <span className="text-sm font-medium" data-testid="text-health-inactive">{contactHealth?.percentages?.inactive || 0}%</span>
                </div>
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <div className="h-3 w-3 rounded-full" style={{ backgroundColor: "hsl(var(--destructive))" }} />
                    <span className="text-sm">Blacklisted</span>
                  </div>
                  <span className="text-sm font-medium" data-testid="text-health-blacklisted">{contactHealth?.percentages?.blacklisted || 0}%</span>
                </div>
                <div className="pt-2 border-t">
                  <p className="text-xs text-muted-foreground">Total: {contactHealth?.total || 0} contacts</p>
                </div>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="overflow-visible">
          <CardHeader className="flex flex-row items-center justify-between gap-4 pb-2">
            <CardTitle className="text-base font-medium">Top Engaged Contacts</CardTitle>
          </CardHeader>
          <CardContent>
            {!leaderboard || leaderboard.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-8 text-center">
                <Users className="h-8 w-8 text-muted-foreground" />
                <p className="mt-2 text-sm text-muted-foreground">No engaged contacts yet</p>
              </div>
            ) : (
              <div className="space-y-2">
                {leaderboard.slice(0, 5).map((contact, index) => (
                  <div
                    key={contact.id}
                    className="flex items-center justify-between gap-4 p-2 rounded-md bg-muted/30"
                    data-testid={`row-leaderboard-${contact.id}`}
                  >
                    <div className="flex items-center gap-3">
                      <span className={`flex h-6 w-6 items-center justify-center rounded-full text-xs font-medium ${
                        index === 0 ? 'bg-yellow-500/20 text-yellow-600' :
                        index === 1 ? 'bg-slate-300/20 text-slate-500' :
                        index === 2 ? 'bg-amber-600/20 text-amber-600' :
                        'bg-muted text-muted-foreground'
                      }`}>
                        {index + 1}
                      </span>
                      <div className="min-w-0">
                        <p className="text-sm font-medium truncate">{contact.email}</p>
                        {contact.country && <p className="text-xs text-muted-foreground">{contact.country}</p>}
                      </div>
                    </div>
                    <div className="flex items-center gap-1">
                      <span className="text-sm font-semibold text-green-600">{contact.leadScore || 0}</span>
                      <span className="text-xs text-muted-foreground">pts</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Golden Path Funnel & Brand Launch Checklist */}
      <div className="grid gap-4 lg:grid-cols-2">
        {/* Golden Path Funnel */}
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-4 pb-2">
            <CardTitle className="text-base font-medium flex items-center gap-2">
              <TrendingUp className="h-4 w-4 text-primary" />
              Golden Path Funnel
            </CardTitle>
          </CardHeader>
          <CardContent>
            {!goldenPath ? (
              <div className="flex flex-col items-center justify-center py-8 text-center">
                <Target className="h-8 w-8 text-muted-foreground" />
                <p className="mt-2 text-sm text-muted-foreground">Loading funnel data...</p>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="flex items-center justify-between p-3 bg-muted/30 rounded-md" data-testid="funnel-registrations">
                  <div className="flex items-center gap-2">
                    <div className="h-3 w-3 rounded-full bg-slate-400" />
                    <span className="text-sm font-medium">Registrations</span>
                  </div>
                  <span className="text-lg font-semibold">{goldenPath.registrations.toLocaleString()}</span>
                </div>
                <div className="flex items-center justify-between p-3 bg-blue-500/10 rounded-md" data-testid="funnel-ftd">
                  <div className="flex items-center gap-2">
                    <div className="h-3 w-3 rounded-full bg-blue-500" />
                    <span className="text-sm font-medium">First Deposit (FTD)</span>
                  </div>
                  <div className="text-right">
                    <span className="text-lg font-semibold">{goldenPath.ftd.toLocaleString()}</span>
                    <span className="text-xs text-muted-foreground ml-2">({goldenPath.conversionRates.regToFtd}%)</span>
                  </div>
                </div>
                <div className="flex items-center justify-between p-3 bg-green-500/10 rounded-md" data-testid="funnel-second">
                  <div className="flex items-center gap-2">
                    <div className="h-3 w-3 rounded-full bg-green-500" />
                    <span className="text-sm font-medium">2nd Deposit</span>
                  </div>
                  <div className="text-right">
                    <span className="text-lg font-semibold">{goldenPath.secondDeposit.toLocaleString()}</span>
                    <span className="text-xs text-muted-foreground ml-2">({goldenPath.conversionRates.ftdToSecond}%)</span>
                  </div>
                </div>
                <div className="flex items-center justify-between p-3 bg-purple-500/10 rounded-md" data-testid="funnel-third">
                  <div className="flex items-center gap-2">
                    <div className="h-3 w-3 rounded-full bg-purple-500" />
                    <span className="text-sm font-medium">3rd Deposit</span>
                  </div>
                  <div className="text-right">
                    <span className="text-lg font-semibold">{goldenPath.thirdDeposit.toLocaleString()}</span>
                    <span className="text-xs text-muted-foreground ml-2">({goldenPath.conversionRates.secondToThird}%)</span>
                  </div>
                </div>
                <div className="flex items-center justify-between p-3 bg-yellow-500/10 rounded-md" data-testid="funnel-vip">
                  <div className="flex items-center gap-2">
                    <div className="h-3 w-3 rounded-full bg-yellow-500" />
                    <span className="text-sm font-medium">VIP Status</span>
                  </div>
                  <div className="text-right">
                    <span className="text-lg font-semibold text-yellow-600">{goldenPath.vip.toLocaleString()}</span>
                    <span className="text-xs text-muted-foreground ml-2">({goldenPath.conversionRates.ftdToVip}% of FTD)</span>
                  </div>
                </div>
                {goldenPath.bonusHunters > 0 && (
                  <div className="flex items-center justify-between p-3 bg-orange-500/10 rounded-md border border-orange-500/30" data-testid="funnel-bonus-hunters">
                    <div className="flex items-center gap-2">
                      <Shield className="h-4 w-4 text-orange-500" />
                      <span className="text-sm font-medium text-orange-600">BonusHunters Blocked</span>
                    </div>
                    <span className="text-lg font-semibold text-orange-600">{goldenPath.bonusHunters}</span>
                  </div>
                )}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Brand Launch Checklist */}
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-4 pb-2">
            <CardTitle className="text-base font-medium flex items-center gap-2">
              <Rocket className="h-4 w-4 text-primary" />
              100k Launch Checklist
            </CardTitle>
            {launchChecklist && (
              <span className={`text-xs px-2 py-1 rounded-full ${
                launchChecklist.readyForLaunch 
                  ? 'bg-green-500/20 text-green-600' 
                  : 'bg-yellow-500/20 text-yellow-600'
              }`}>
                {launchChecklist.readyForLaunch ? 'Ready' : 'Not Ready'}
              </span>
            )}
          </CardHeader>
          <CardContent>
            {!launchChecklist ? (
              <div className="flex flex-col items-center justify-center py-8 text-center">
                <Rocket className="h-8 w-8 text-muted-foreground" />
                <p className="mt-2 text-sm text-muted-foreground">Loading checklist...</p>
              </div>
            ) : (
              <div className="space-y-2">
                <div className={`flex items-center justify-between p-2 rounded-md ${
                  launchChecklist.checklist.promotionShield.passed ? 'bg-green-500/10' : 'bg-destructive/10'
                }`} data-testid="check-shield">
                  <div className="flex items-center gap-2">
                    {launchChecklist.checklist.promotionShield.passed 
                      ? <CheckCircle className="h-4 w-4 text-green-600" />
                      : <XCircle className="h-4 w-4 text-destructive" />
                    }
                    <span className="text-sm">Promotion Shield</span>
                  </div>
                  <span className="text-xs text-muted-foreground">{launchChecklist.checklist.promotionShield.action}</span>
                </div>
                <div className={`flex items-center justify-between p-2 rounded-md ${
                  launchChecklist.checklist.ipWarmupCompliance.passed ? 'bg-green-500/10' : 'bg-destructive/10'
                }`} data-testid="check-warmup">
                  <div className="flex items-center gap-2">
                    {launchChecklist.checklist.ipWarmupCompliance.passed 
                      ? <CheckCircle className="h-4 w-4 text-green-600" />
                      : <XCircle className="h-4 w-4 text-destructive" />
                    }
                    <span className="text-sm">IP Warmup ({launchChecklist.checklist.ipWarmupCompliance.activeNodes} nodes)</span>
                  </div>
                  <span className="text-xs text-muted-foreground">{launchChecklist.checklist.ipWarmupCompliance.action}</span>
                </div>
                <div className={`flex items-center justify-between p-2 rounded-md ${
                  launchChecklist.checklist.lifecycleActivation.passed ? 'bg-green-500/10' : 'bg-destructive/10'
                }`} data-testid="check-lifecycle">
                  <div className="flex items-center gap-2">
                    {launchChecklist.checklist.lifecycleActivation.passed 
                      ? <CheckCircle className="h-4 w-4 text-green-600" />
                      : <XCircle className="h-4 w-4 text-destructive" />
                    }
                    <span className="text-sm">42-Day Lifecycle ({launchChecklist.checklist.lifecycleActivation.eligibleContacts.toLocaleString()} eligible)</span>
                  </div>
                  <span className="text-xs text-muted-foreground">{launchChecklist.checklist.lifecycleActivation.action}</span>
                </div>
                <div className={`flex items-center justify-between p-2 rounded-md ${
                  launchChecklist.checklist.timezonePopulation.passed ? 'bg-green-500/10' : 'bg-destructive/10'
                }`} data-testid="check-timezone">
                  <div className="flex items-center gap-2">
                    {launchChecklist.checklist.timezonePopulation.passed 
                      ? <CheckCircle className="h-4 w-4 text-green-600" />
                      : <XCircle className="h-4 w-4 text-destructive" />
                    }
                    <span className="text-sm">Timezone Coverage ({launchChecklist.checklist.timezonePopulation.coverage}%)</span>
                  </div>
                  <span className="text-xs text-muted-foreground">{launchChecklist.checklist.timezonePopulation.action}</span>
                </div>
                <div className={`flex items-center justify-between p-2 rounded-md ${
                  launchChecklist.checklist.domainHealth.passed ? 'bg-green-500/10' : 'bg-destructive/10'
                }`} data-testid="check-domain">
                  <div className="flex items-center gap-2">
                    {launchChecklist.checklist.domainHealth.passed 
                      ? <CheckCircle className="h-4 w-4 text-green-600" />
                      : <XCircle className="h-4 w-4 text-destructive" />
                    }
                    <span className="text-sm">Domain Health ({launchChecklist.checklist.domainHealth.healthyDomains}/{launchChecklist.checklist.domainHealth.totalDomains})</span>
                  </div>
                  <span className="text-xs text-muted-foreground">{launchChecklist.checklist.domainHealth.action}</span>
                </div>
                <div className={`flex items-center justify-between p-2 rounded-md ${
                  launchChecklist.checklist.volumeScheduling.passed ? 'bg-green-500/10' : 'bg-destructive/10'
                }`} data-testid="check-volume">
                  <div className="flex items-center gap-2">
                    {launchChecklist.checklist.volumeScheduling.passed 
                      ? <CheckCircle className="h-4 w-4 text-green-600" />
                      : <XCircle className="h-4 w-4 text-destructive" />
                    }
                    <span className="text-sm">Volume Scheduling ({launchChecklist.checklist.volumeScheduling.activeCampaigns} campaigns)</span>
                  </div>
                  <span className="text-xs text-muted-foreground">{launchChecklist.checklist.volumeScheduling.action}</span>
                </div>
                <div className="pt-2 mt-2 border-t">
                  <p className="text-xs text-muted-foreground">
                    {launchChecklist.allChecksPassed 
                      ? "All preflight checks passed. Ready for high-volume sending."
                      : "Complete remaining checks before launching 100k+ campaigns."
                    }
                  </p>
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Brand Performance Analytics */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-4 pb-2">
          <CardTitle className="text-base font-medium">Brand Performance Report (NGR)</CardTitle>
        </CardHeader>
        <CardContent>
          {!brandAnalytics || brandAnalytics.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-8 text-center">
              <Building2 className="h-8 w-8 text-muted-foreground" />
              <p className="mt-2 text-sm text-muted-foreground">No brand data available yet</p>
              <p className="text-xs text-muted-foreground">Import contacts with brand assignments to see analytics</p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-muted-foreground">
                    <th className="text-left p-2 font-medium">Brand</th>
                    <th className="text-right p-2 font-medium">Users</th>
                    <th className="text-right p-2 font-medium">Leads</th>
                    <th className="text-right p-2 font-medium">Depositors</th>
                    <th className="text-right p-2 font-medium">VIPs</th>
                    <th className="text-right p-2 font-medium">Bonus Hunters</th>
                    <th className="text-right p-2 font-medium">At-Risk</th>
                    <th className="text-right p-2 font-medium">Gross Rev</th>
                    <th className="text-right p-2 font-medium">Bonuses</th>
                    <th className="text-right p-2 font-medium">Cashback</th>
                    <th className="text-right p-2 font-medium">NGR</th>
                    <th className="text-right p-2 font-medium">NGR/User</th>
                    <th className="text-right p-2 font-medium">Conv %</th>
                  </tr>
                </thead>
                <tbody>
                  {brandAnalytics.map((brand) => {
                    const ngr = parseFloat(brand.netGamingRevenue || '0');
                    const isNegativeNGR = ngr < 0;
                    return (
                      <tr key={brand.brandId} className="border-b last:border-b-0 hover-elevate" data-testid={`row-brand-${brand.brandId}`}>
                        <td className="p-2 font-medium">{brand.brandName}</td>
                        <td className="p-2 text-right">{brand.totalUsers.toLocaleString()}</td>
                        <td className="p-2 text-right text-muted-foreground">{brand.leads.toLocaleString()}</td>
                        <td className="p-2 text-right text-blue-600">{brand.depositors.toLocaleString()}</td>
                        <td className="p-2 text-right">
                          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-yellow-500/20 text-yellow-600">
                            {brand.vips}
                          </span>
                        </td>
                        <td className="p-2 text-right">
                          {(brand.bonusHunters || 0) > 0 ? (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-orange-500/20 text-orange-600">
                              {brand.bonusHunters}
                            </span>
                          ) : (
                            <span className="text-muted-foreground">0</span>
                          )}
                        </td>
                        <td className="p-2 text-right">
                          {brand.atRiskVips > 0 ? (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-destructive/20 text-destructive">
                              {brand.atRiskVips}
                            </span>
                          ) : (
                            <span className="text-muted-foreground">0</span>
                          )}
                        </td>
                        <td className="p-2 text-right text-green-600">${parseFloat(brand.totalRevenue).toLocaleString()}</td>
                        <td className="p-2 text-right text-orange-600">-${parseFloat(brand.totalBonuses || '0').toLocaleString()}</td>
                        <td className="p-2 text-right text-orange-600">-${parseFloat(brand.totalCashback || '0').toLocaleString()}</td>
                        <td className={`p-2 text-right font-medium ${isNegativeNGR ? 'text-destructive' : 'text-green-600'}`}>
                          {isNegativeNGR ? '-' : ''}${Math.abs(ngr).toLocaleString()}
                        </td>
                        <td className="p-2 text-right">${brand.ngrPerUser || '0.00'}</td>
                        <td className="p-2 text-right">
                          <span className={parseFloat(brand.conversionRate) < 0.5 ? 'text-destructive' : 'text-green-600'}>
                            {brand.conversionRate}%
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Negative Revenue Alerts */}
      {brandAnalytics && brandAnalytics.some(b => parseFloat(b.netGamingRevenue || '0') < 0) && (
        <Card className="border-destructive/50">
          <CardHeader className="flex flex-row items-center justify-between gap-4 pb-2">
            <CardTitle className="text-base font-medium text-destructive flex items-center gap-2">
              <AlertTriangle className="h-4 w-4" />
              Negative Revenue Alert
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-muted-foreground mb-3">
              The following brands have negative NGR (bonuses + cashback exceed deposits). This may indicate bonus abuse patterns.
            </p>
            <div className="space-y-2">
              {brandAnalytics
                .filter(b => parseFloat(b.netGamingRevenue || '0') < 0)
                .map(brand => (
                  <div key={brand.brandId} className="flex items-center justify-between p-2 bg-destructive/10 rounded-md" data-testid={`alert-negative-ngr-${brand.brandId}`}>
                    <span className="font-medium">{brand.brandName}</span>
                    <span className="text-destructive font-medium">
                      NGR: -${Math.abs(parseFloat(brand.netGamingRevenue || '0')).toLocaleString()}
                    </span>
                  </div>
                ))}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
