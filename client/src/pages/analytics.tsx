import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { StatusBadge } from "@/components/status-badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Progress } from "@/components/ui/progress";
import { Badge } from "@/components/ui/badge";
import {
  Mail,
  CheckCircle,
  MousePointerClick,
  Eye,
  AlertTriangle,
  XCircle,
  TrendingUp,
  TrendingDown,
  Activity,
  Globe,
  Shield,
  Zap,
  BarChart3,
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
  PieChart,
  Pie,
  Cell,
  Legend,
  LineChart,
  Line,
} from "recharts";
import type { Brand } from "@shared/schema";

interface AnalyticsOverview {
  sent: number;
  delivered: number;
  opened: number;
  clicked: number;
  bounced: number;
  complained: number;
  unsubscribed: number;
  deliveryRate: number;
  openRate: number;
  clickRate: number;
  bounceRate: number;
  complaintRate: number;
  throughputPerHour: number;
}

interface DomainHealthScore {
  id: number;
  domain: string;
  healthScore: number;
  spfStatus: string;
  dkimStatus: string;
  dmarcStatus: string;
  warmupStatus: string;
  warmupDay: number;
  sentToday: number;
  dailyLimit: number;
  deliveryRate: number;
  bounceRate: number;
  complaintRate: number;
  lastChecked: string | null;
}

interface EngagementDataPoint {
  timestamp: string;
  sent: number;
  delivered: number;
  opened: number;
  clicked: number;
  bounced: number;
}

interface ProviderMetric {
  provider: string;
  sent: number;
  delivered: number;
  opened: number;
  clicked: number;
  bounced: number;
  deliveryRate: number;
  openRate: number;
  clickRate: number;
  avgResponseTime: number;
}

interface CampaignMetric {
  id: number;
  name: string;
  status: string;
  sent: number;
  delivered: number;
  opened: number;
  clicked: number;
  bounced: number;
  openRate: number;
  clickRate: number;
  deliveryRate: number;
}

const COLORS = ['hsl(var(--chart-1))', 'hsl(var(--chart-2))', 'hsl(var(--chart-3))', 'hsl(var(--chart-4))', 'hsl(var(--chart-5))'];

function MetricCard({ 
  title, 
  value, 
  subtitle, 
  icon: Icon, 
  trend, 
  trendValue,
  status 
}: { 
  title: string; 
  value: string | number; 
  subtitle?: string; 
  icon: typeof Mail; 
  trend?: 'up' | 'down' | 'neutral';
  trendValue?: string;
  status?: 'success' | 'warning' | 'danger';
}) {
  return (
    <Card>
      <CardContent className="p-6">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className={`p-2 rounded-lg ${
              status === 'success' ? 'bg-green-500/10 text-green-500' :
              status === 'warning' ? 'bg-yellow-500/10 text-yellow-500' :
              status === 'danger' ? 'bg-red-500/10 text-red-500' :
              'bg-muted text-muted-foreground'
            }`}>
              <Icon className="h-5 w-5" />
            </div>
            <div>
              <p className="text-sm text-muted-foreground">{title}</p>
              <p className="text-2xl font-semibold">{value}</p>
              {subtitle && <p className="text-xs text-muted-foreground">{subtitle}</p>}
            </div>
          </div>
          {trend && trendValue && (
            <div className={`flex items-center gap-1 text-sm ${
              trend === 'up' ? 'text-green-500' : 
              trend === 'down' ? 'text-red-500' : 
              'text-muted-foreground'
            }`}>
              {trend === 'up' ? <TrendingUp className="h-4 w-4" /> : 
               trend === 'down' ? <TrendingDown className="h-4 w-4" /> : null}
              <span>{trendValue}</span>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function getHealthColor(score: number): string {
  if (score >= 80) return 'text-green-500';
  if (score >= 60) return 'text-yellow-500';
  if (score >= 40) return 'text-orange-500';
  return 'text-red-500';
}

function getHealthBgColor(score: number): string {
  if (score >= 80) return 'bg-green-500';
  if (score >= 60) return 'bg-yellow-500';
  if (score >= 40) return 'bg-orange-500';
  return 'bg-red-500';
}

function getDnsStatusVariant(status: string): 'success' | 'warning' | 'error' | 'neutral' {
  if (status === 'valid' || status === 'verified') return 'success';
  if (status === 'invalid') return 'error';
  return 'warning';
}

export default function AnalyticsPage() {
  const [timeRange, setTimeRange] = useState<string>("24h");
  const [selectedBrandId, setSelectedBrandId] = useState<string>("all");

  const { data: brands } = useQuery<Brand[]>({
    queryKey: ["/api/brands"],
  });

  const overviewUrl = `/api/analytics/overview?range=${timeRange}${selectedBrandId !== "all" ? `&brandId=${selectedBrandId}` : ""}`;
  const { data: overview, isLoading: overviewLoading } = useQuery<AnalyticsOverview>({
    queryKey: [overviewUrl],
  });

  const { data: domainHealth, isLoading: domainHealthLoading } = useQuery<DomainHealthScore[]>({
    queryKey: ["/api/analytics/domains"],
  });

  const engagementUrl = `/api/analytics/engagement?range=${timeRange}${selectedBrandId !== "all" ? `&brandId=${selectedBrandId}` : ""}`;
  const { data: engagement, isLoading: engagementLoading } = useQuery<EngagementDataPoint[]>({
    queryKey: [engagementUrl],
  });

  const providersUrl = `/api/analytics/providers?range=${timeRange}`;
  const { data: providers, isLoading: providersLoading } = useQuery<ProviderMetric[]>({
    queryKey: [providersUrl],
  });

  const { data: campaignMetrics, isLoading: campaignsLoading } = useQuery<CampaignMetric[]>({
    queryKey: ["/api/analytics/campaigns"],
  });

  const formatNumber = (num: number) => {
    if (num >= 1000000) return (num / 1000000).toFixed(1) + 'M';
    if (num >= 1000) return (num / 1000).toFixed(1) + 'K';
    return num.toString();
  };

  const formatPercent = (num: number) => {
    return num.toFixed(1) + '%';
  };

  const formatTimestamp = (timestamp: string) => {
    const date = new Date(timestamp);
    if (timeRange === '1h' || timeRange === '24h') {
      return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
  };

  const pieData = overview ? [
    { name: 'Delivered', value: overview.delivered, color: COLORS[0] },
    { name: 'Opened', value: overview.opened, color: COLORS[1] },
    { name: 'Clicked', value: overview.clicked, color: COLORS[2] },
    { name: 'Bounced', value: overview.bounced, color: COLORS[3] },
    { name: 'Complained', value: overview.complained, color: COLORS[4] },
  ].filter(d => d.value > 0) : [];

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <PageHeader
          title="Analytics"
          description="Real-time email delivery metrics and engagement tracking"
        />
        <div className="flex items-center gap-3">
          <Select value={selectedBrandId} onValueChange={setSelectedBrandId}>
            <SelectTrigger className="w-[180px]" data-testid="select-brand-filter">
              <SelectValue placeholder="All Brands" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Brands</SelectItem>
              {brands?.map((b) => (
                <SelectItem key={b.id} value={b.id.toString()}>{b.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={timeRange} onValueChange={setTimeRange}>
            <SelectTrigger className="w-[140px]" data-testid="select-time-range">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="1h">Last Hour</SelectItem>
              <SelectItem value="24h">Last 24 Hours</SelectItem>
              <SelectItem value="7d">Last 7 Days</SelectItem>
              <SelectItem value="30d">Last 30 Days</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      {overviewLoading ? (
        <div className="grid gap-4 grid-cols-2 lg:grid-cols-4">
          {[...Array(8)].map((_, i) => (
            <Card key={i}>
              <CardContent className="p-6">
                <Skeleton className="h-16 w-full" />
              </CardContent>
            </Card>
          ))}
        </div>
      ) : overview && (
        <>
          <div className="grid gap-4 grid-cols-2 lg:grid-cols-4">
            <MetricCard
              title="Emails Sent"
              value={formatNumber(overview.sent)}
              subtitle={`${overview.throughputPerHour}/hr throughput`}
              icon={Mail}
              status="success"
            />
            <MetricCard
              title="Delivered"
              value={formatNumber(overview.delivered)}
              subtitle={`${formatPercent(overview.deliveryRate)} delivery rate`}
              icon={CheckCircle}
              status={overview.deliveryRate >= 95 ? 'success' : overview.deliveryRate >= 90 ? 'warning' : 'danger'}
            />
            <MetricCard
              title="Opened"
              value={formatNumber(overview.opened)}
              subtitle={`${formatPercent(overview.openRate)} open rate`}
              icon={Eye}
              status={overview.openRate >= 20 ? 'success' : overview.openRate >= 10 ? 'warning' : 'danger'}
            />
            <MetricCard
              title="Clicked"
              value={formatNumber(overview.clicked)}
              subtitle={`${formatPercent(overview.clickRate)} click rate`}
              icon={MousePointerClick}
              status={overview.clickRate >= 3 ? 'success' : overview.clickRate >= 1 ? 'warning' : 'danger'}
            />
          </div>

          <div className="grid gap-4 grid-cols-2 lg:grid-cols-4">
            <MetricCard
              title="Bounced"
              value={formatNumber(overview.bounced)}
              subtitle={`${formatPercent(overview.bounceRate)} bounce rate`}
              icon={XCircle}
              status={overview.bounceRate <= 2 ? 'success' : overview.bounceRate <= 5 ? 'warning' : 'danger'}
            />
            <MetricCard
              title="Complaints"
              value={formatNumber(overview.complained)}
              subtitle={`${formatPercent(overview.complaintRate)} complaint rate`}
              icon={AlertTriangle}
              status={overview.complaintRate <= 0.1 ? 'success' : overview.complaintRate <= 0.3 ? 'warning' : 'danger'}
            />
            <MetricCard
              title="Unsubscribed"
              value={formatNumber(overview.unsubscribed)}
              icon={TrendingDown}
            />
            <MetricCard
              title="Throughput"
              value={`${formatNumber(overview.throughputPerHour)}/hr`}
              subtitle="Average send rate"
              icon={Zap}
              status="success"
            />
          </div>
        </>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Activity className="h-5 w-5" />
              Engagement Over Time
            </CardTitle>
            <CardDescription>Sends, opens, and clicks timeline</CardDescription>
          </CardHeader>
          <CardContent>
            {engagementLoading ? (
              <Skeleton className="h-[300px] w-full" />
            ) : engagement && engagement.length > 0 ? (
              <ResponsiveContainer width="100%" height={300}>
                <AreaChart data={engagement}>
                  <CartesianGrid strokeDasharray="3 3" className="stroke-muted" />
                  <XAxis 
                    dataKey="timestamp" 
                    tickFormatter={formatTimestamp}
                    className="text-xs"
                  />
                  <YAxis className="text-xs" />
                  <Tooltip 
                    contentStyle={{ 
                      backgroundColor: 'hsl(var(--card))', 
                      border: '1px solid hsl(var(--border))',
                      borderRadius: '8px'
                    }}
                    labelFormatter={formatTimestamp}
                  />
                  <Area 
                    type="monotone" 
                    dataKey="sent" 
                    stackId="1"
                    stroke="hsl(var(--chart-1))" 
                    fill="hsl(var(--chart-1))"
                    fillOpacity={0.3}
                    name="Sent"
                  />
                  <Area 
                    type="monotone" 
                    dataKey="opened" 
                    stackId="2"
                    stroke="hsl(var(--chart-2))" 
                    fill="hsl(var(--chart-2))"
                    fillOpacity={0.3}
                    name="Opened"
                  />
                  <Area 
                    type="monotone" 
                    dataKey="clicked" 
                    stackId="3"
                    stroke="hsl(var(--chart-3))" 
                    fill="hsl(var(--chart-3))"
                    fillOpacity={0.3}
                    name="Clicked"
                  />
                </AreaChart>
              </ResponsiveContainer>
            ) : (
              <div className="flex items-center justify-center h-[300px] text-muted-foreground">
                No engagement data available for this period
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <BarChart3 className="h-5 w-5" />
              Event Distribution
            </CardTitle>
            <CardDescription>Breakdown of email events</CardDescription>
          </CardHeader>
          <CardContent>
            {overviewLoading ? (
              <Skeleton className="h-[300px] w-full" />
            ) : pieData.length > 0 ? (
              <ResponsiveContainer width="100%" height={300}>
                <PieChart>
                  <Pie
                    data={pieData}
                    cx="50%"
                    cy="50%"
                    innerRadius={60}
                    outerRadius={100}
                    paddingAngle={2}
                    dataKey="value"
                    label={({ name, percent }) => `${name} ${(percent * 100).toFixed(0)}%`}
                    labelLine={false}
                  >
                    {pieData.map((entry, index) => (
                      <Cell key={`cell-${index}`} fill={entry.color} />
                    ))}
                  </Pie>
                  <Tooltip />
                  <Legend />
                </PieChart>
              </ResponsiveContainer>
            ) : (
              <div className="flex items-center justify-center h-[300px] text-muted-foreground">
                No event data available
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Globe className="h-5 w-5" />
            Domain Health Scores
          </CardTitle>
          <CardDescription>DNS configuration and reputation status for all sending domains</CardDescription>
        </CardHeader>
        <CardContent>
          {domainHealthLoading ? (
            <div className="space-y-4">
              {[...Array(3)].map((_, i) => (
                <Skeleton key={i} className="h-20 w-full" />
              ))}
            </div>
          ) : domainHealth && domainHealth.length > 0 ? (
            <div className="space-y-4">
              {domainHealth.map((domain) => (
                <div 
                  key={domain.id} 
                  className="flex items-center justify-between p-4 rounded-lg border bg-card"
                  data-testid={`domain-health-${domain.id}`}
                >
                  <div className="flex items-center gap-4">
                    <div className={`w-12 h-12 rounded-full flex items-center justify-center ${getHealthBgColor(domain.healthScore)} bg-opacity-10`}>
                      <span className={`text-lg font-bold ${getHealthColor(domain.healthScore)}`}>
                        {domain.healthScore}
                      </span>
                    </div>
                    <div>
                      <p className="font-medium">{domain.domain}</p>
                      <div className="flex items-center gap-2 mt-1">
                        <StatusBadge status="SPF" variant={getDnsStatusVariant(domain.spfStatus)} />
                        <StatusBadge status="DKIM" variant={getDnsStatusVariant(domain.dkimStatus)} />
                        <StatusBadge status="DMARC" variant={getDnsStatusVariant(domain.dmarcStatus)} />
                        {domain.warmupStatus === 'warming' && (
                          <Badge variant="outline" className="text-xs">
                            Day {domain.warmupDay}
                          </Badge>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-6 text-sm">
                    <div className="text-right">
                      <p className="text-muted-foreground">Delivery</p>
                      <p className="font-medium">{domain.deliveryRate}%</p>
                    </div>
                    <div className="text-right">
                      <p className="text-muted-foreground">Bounce</p>
                      <p className="font-medium">{domain.bounceRate}%</p>
                    </div>
                    <div className="text-right">
                      <p className="text-muted-foreground">Sent Today</p>
                      <p className="font-medium">{formatNumber(domain.sentToday)}</p>
                    </div>
                    <div className="w-24">
                      <Progress 
                        value={domain.dailyLimit > 0 ? (domain.sentToday / domain.dailyLimit) * 100 : 0} 
                        className="h-2"
                      />
                      <p className="text-xs text-muted-foreground mt-1 text-center">
                        {domain.dailyLimit > 0 ? `${Math.round((domain.sentToday / domain.dailyLimit) * 100)}%` : 'N/A'}
                      </p>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="flex items-center justify-center h-32 text-muted-foreground">
              No domains configured
            </div>
          )}
        </CardContent>
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Shield className="h-5 w-5" />
              Provider Performance
            </CardTitle>
            <CardDescription>Delivery metrics by email provider</CardDescription>
          </CardHeader>
          <CardContent>
            {providersLoading ? (
              <div className="space-y-4">
                {[...Array(3)].map((_, i) => (
                  <Skeleton key={i} className="h-16 w-full" />
                ))}
              </div>
            ) : providers && providers.length > 0 ? (
              <div className="space-y-3">
                <div className="grid grid-cols-8 gap-2 text-xs text-muted-foreground font-medium px-3 pb-2 border-b">
                  <div>Provider</div>
                  <div className="text-right">Sent</div>
                  <div className="text-right">Opens</div>
                  <div className="text-right">Clicks</div>
                  <div className="text-right">Delivery</div>
                  <div className="text-right">Open Rate</div>
                  <div className="text-right">Click Rate</div>
                  <div className="text-right">Performance</div>
                </div>
                {providers.map((provider) => {
                  const overallScore = (provider.deliveryRate * 0.4) + (provider.openRate * 0.35) + (provider.clickRate * 0.25);
                  return (
                    <div 
                      key={provider.provider} 
                      className="grid grid-cols-8 gap-2 items-center p-3 rounded-lg border hover-elevate"
                      data-testid={`provider-${provider.provider}`}
                    >
                      <div>
                        <Badge variant="outline" className="uppercase font-mono text-xs">
                          {provider.provider}
                        </Badge>
                      </div>
                      <div className="text-right font-medium">{formatNumber(provider.sent)}</div>
                      <div className="text-right">{formatNumber(provider.opened)}</div>
                      <div className="text-right">{formatNumber(provider.clicked)}</div>
                      <div className={`text-right font-medium ${
                        provider.deliveryRate >= 95 ? 'text-green-500' : 
                        provider.deliveryRate >= 90 ? 'text-yellow-500' : 'text-red-500'
                      }`}>
                        {provider.deliveryRate}%
                      </div>
                      <div className={`text-right font-medium ${
                        provider.openRate >= 25 ? 'text-green-500' : 
                        provider.openRate >= 15 ? 'text-yellow-500' : 'text-muted-foreground'
                      }`}>
                        {provider.openRate}%
                      </div>
                      <div className={`text-right font-medium ${
                        provider.clickRate >= 5 ? 'text-green-500' : 
                        provider.clickRate >= 2 ? 'text-yellow-500' : 'text-muted-foreground'
                      }`}>
                        {provider.clickRate}%
                      </div>
                      <div className="flex items-center gap-2 justify-end">
                        <Progress value={overallScore} className="h-2 w-16" />
                        <span className="text-xs font-medium w-8">{Math.round(overallScore)}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="flex items-center justify-center h-32 text-muted-foreground">
                No provider data available
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Mail className="h-5 w-5" />
              Top Campaigns
            </CardTitle>
            <CardDescription>Recent campaign performance</CardDescription>
          </CardHeader>
          <CardContent>
            {campaignsLoading ? (
              <div className="space-y-4">
                {[...Array(5)].map((_, i) => (
                  <Skeleton key={i} className="h-12 w-full" />
                ))}
              </div>
            ) : campaignMetrics && campaignMetrics.length > 0 ? (
              <div className="space-y-3">
                {campaignMetrics.slice(0, 5).map((campaign) => (
                  <div 
                    key={campaign.id} 
                    className="flex items-center justify-between p-3 rounded-lg border"
                    data-testid={`campaign-metric-${campaign.id}`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <StatusBadge status={campaign.status} />
                      <span className="text-sm font-medium truncate">{campaign.name}</span>
                    </div>
                    <div className="flex items-center gap-4 text-xs">
                      <div className="text-right">
                        <p className="text-muted-foreground">Open</p>
                        <p className="font-medium">{campaign.openRate}%</p>
                      </div>
                      <div className="text-right">
                        <p className="text-muted-foreground">Click</p>
                        <p className="font-medium">{campaign.clickRate}%</p>
                      </div>
                      <div className="text-right">
                        <p className="text-muted-foreground">Sent</p>
                        <p className="font-medium">{formatNumber(campaign.sent)}</p>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="flex items-center justify-center h-32 text-muted-foreground">
                No campaign data available
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
