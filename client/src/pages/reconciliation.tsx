import { useQuery } from "@tanstack/react-query";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useState } from "react";
import {
  ShieldCheck,
  ShieldAlert,
  AlertTriangle,
  Info,
  RefreshCw,
  ArrowRightLeft,
  Clock,
  Send,
  CheckCircle,
  XCircle,
  Eye,
  MousePointerClick,
  Ban,
  Loader2,
  TrendingUp,
  TrendingDown,
} from "lucide-react";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  LineChart,
  Line,
  Legend,
} from "recharts";
import { queryClient } from "@/lib/queryClient";

interface ReconciliationData {
  period: { hours: number; from: string; to: string };
  healthScore: number;
  alerts: Array<{ level: string; message: string }>;
  queue: {
    totalReceived: number;
    sent: number;
    queued: number;
    failed: number;
    processing: number;
    deliveryRate: number;
  };
  events: Record<string, number>;
  providerBreakdown: Array<{ provider: string; status: string; count: number }>;
  hourlyFlow: Array<{ hour: string; received: number; sent: number; failed: number }>;
  staleQueueItems: number;
  duplicates: Array<{ contact_id: number; campaign_id: number; count: number }>;
}

function getHealthColor(score: number): string {
  if (score >= 80) return "text-green-600 dark:text-green-400";
  if (score >= 50) return "text-yellow-600 dark:text-yellow-400";
  return "text-red-600 dark:text-red-400";
}

function getHealthBg(score: number): string {
  if (score >= 80) return "bg-green-500/10";
  if (score >= 50) return "bg-yellow-500/10";
  return "bg-red-500/10";
}

function getAlertIcon(level: string) {
  switch (level) {
    case "critical": return <XCircle className="w-4 h-4 text-red-500" />;
    case "warning": return <AlertTriangle className="w-4 h-4 text-yellow-500" />;
    default: return <Info className="w-4 h-4 text-blue-500" />;
  }
}

function getAlertBadgeVariant(level: string): "destructive" | "secondary" | "outline" {
  switch (level) {
    case "critical": return "destructive";
    case "warning": return "secondary";
    default: return "outline";
  }
}

function formatNumber(n: number): string {
  if (n >= 1000000) return (n / 1000000).toFixed(1) + "M";
  if (n >= 1000) return (n / 1000).toFixed(1) + "K";
  return n.toString();
}

function formatHour(hourStr: string): string {
  try {
    const d = new Date(hourStr);
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  } catch {
    return hourStr;
  }
}

export default function ReconciliationPage() {
  const [hours, setHours] = useState("24");

  const { data, isLoading, isFetching } = useQuery<ReconciliationData>({
    queryKey: ["/api/reconciliation-dashboard", hours],
    queryFn: async () => {
      const res = await fetch(`/api/reconciliation-dashboard?hours=${hours}`);
      if (!res.ok) throw new Error("Failed to fetch reconciliation data");
      return res.json();
    },
    refetchInterval: 60000,
  });

  const handleRefresh = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/reconciliation-dashboard", hours] });
  };

  const hourlyData = (data?.hourlyFlow || [])
    .map((h) => ({
      ...h,
      label: formatHour(h.hour),
    }))
    .reverse();

  const providerSummary: Record<string, { sent: number; failed: number; queued: number }> = {};
  for (const row of data?.providerBreakdown || []) {
    if (!providerSummary[row.provider]) {
      providerSummary[row.provider] = { sent: 0, failed: 0, queued: 0 };
    }
    if (row.status === "sent") providerSummary[row.provider].sent = row.count;
    else if (row.status === "failed") providerSummary[row.provider].failed = row.count;
    else if (row.status === "queued") providerSummary[row.provider].queued = row.count;
  }

  const providerData = Object.entries(providerSummary).map(([provider, stats]) => ({
    provider: provider === "pending" ? "Pending" : provider.toUpperCase(),
    ...stats,
  }));

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="p-6 max-w-[1400px] mx-auto space-y-6">
        <div className="flex items-center justify-between gap-4 flex-wrap">
          <PageHeader
            title="Cross-Verification"
            description="Brain ↔ MailForge data reconciliation and integrity checks"
          />
          <div className="flex items-center gap-2 flex-wrap">
            <Select value={hours} onValueChange={setHours}>
              <SelectTrigger className="w-[140px]" data-testid="select-hours">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="6">Last 6 hours</SelectItem>
                <SelectItem value="12">Last 12 hours</SelectItem>
                <SelectItem value="24">Last 24 hours</SelectItem>
                <SelectItem value="48">Last 48 hours</SelectItem>
                <SelectItem value="168">Last 7 days</SelectItem>
              </SelectContent>
            </Select>
            <Button
              variant="outline"
              size="default"
              onClick={handleRefresh}
              disabled={isFetching}
              data-testid="button-refresh"
            >
              <RefreshCw className={`w-4 h-4 mr-2 ${isFetching ? "animate-spin" : ""}`} />
              Refresh
            </Button>
          </div>
        </div>

        {isLoading ? (
          <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
            {[...Array(4)].map((_, i) => (
              <Card key={i}><CardContent className="p-6"><Skeleton className="h-20" /></CardContent></Card>
            ))}
          </div>
        ) : data ? (
          <>
            <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
              <Card className={getHealthBg(data.healthScore)}>
                <CardContent className="p-6">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <p className="text-sm text-muted-foreground">Health Score</p>
                      <p className={`text-3xl font-bold mt-1 ${getHealthColor(data.healthScore)}`} data-testid="text-health-score">
                        {data.healthScore}/100
                      </p>
                    </div>
                    {data.healthScore >= 80 ? (
                      <ShieldCheck className="w-10 h-10 text-green-500 opacity-50" />
                    ) : data.healthScore >= 50 ? (
                      <ShieldAlert className="w-10 h-10 text-yellow-500 opacity-50" />
                    ) : (
                      <ShieldAlert className="w-10 h-10 text-red-500 opacity-50" />
                    )}
                  </div>
                </CardContent>
              </Card>

              <Card>
                <CardContent className="p-6">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <p className="text-sm text-muted-foreground">Received from Brain</p>
                      <p className="text-3xl font-bold mt-1" data-testid="text-total-received">
                        {formatNumber(data.queue.totalReceived)}
                      </p>
                    </div>
                    <ArrowRightLeft className="w-10 h-10 text-muted-foreground opacity-30" />
                  </div>
                </CardContent>
              </Card>

              <Card>
                <CardContent className="p-6">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <p className="text-sm text-muted-foreground">Delivery Rate</p>
                      <p className="text-3xl font-bold mt-1" data-testid="text-delivery-rate">
                        {data.queue.deliveryRate}%
                      </p>
                    </div>
                    {data.queue.deliveryRate >= 90 ? (
                      <TrendingUp className="w-10 h-10 text-green-500 opacity-30" />
                    ) : (
                      <TrendingDown className="w-10 h-10 text-red-500 opacity-30" />
                    )}
                  </div>
                </CardContent>
              </Card>

              <Card>
                <CardContent className="p-6">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <p className="text-sm text-muted-foreground">Stale Queue Items</p>
                      <p className="text-3xl font-bold mt-1" data-testid="text-stale-items">
                        {formatNumber(data.staleQueueItems)}
                      </p>
                    </div>
                    <Clock className="w-10 h-10 text-muted-foreground opacity-30" />
                  </div>
                </CardContent>
              </Card>
            </div>

            {data.alerts.length > 0 && (
              <Card>
                <CardHeader className="flex flex-row items-center justify-between gap-4 pb-3">
                  <CardTitle className="text-base">Alerts</CardTitle>
                  <Badge variant="secondary">{data.alerts.length}</Badge>
                </CardHeader>
                <CardContent className="space-y-2">
                  {data.alerts.map((alert, i) => (
                    <div key={i} className="flex items-start gap-3 p-3 rounded-md bg-muted/50" data-testid={`alert-item-${i}`}>
                      {getAlertIcon(alert.level)}
                      <div className="flex-1 min-w-0">
                        <p className="text-sm">{alert.message}</p>
                      </div>
                      <Badge variant={getAlertBadgeVariant(alert.level)} className="shrink-0">
                        {alert.level}
                      </Badge>
                    </div>
                  ))}
                </CardContent>
              </Card>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <Card>
                <CardHeader className="pb-3">
                  <CardTitle className="text-base">Queue Status</CardTitle>
                </CardHeader>
                <CardContent>
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <Send className="w-4 h-4 text-green-500" />
                        <span className="text-sm">Sent</span>
                      </div>
                      <span className="font-mono text-sm font-medium" data-testid="text-queue-sent">{data.queue.sent.toLocaleString()}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <Clock className="w-4 h-4 text-yellow-500" />
                        <span className="text-sm">Queued</span>
                      </div>
                      <span className="font-mono text-sm font-medium" data-testid="text-queue-queued">{data.queue.queued.toLocaleString()}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <Loader2 className="w-4 h-4 text-blue-500" />
                        <span className="text-sm">Processing</span>
                      </div>
                      <span className="font-mono text-sm font-medium" data-testid="text-queue-processing">{data.queue.processing.toLocaleString()}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <XCircle className="w-4 h-4 text-red-500" />
                        <span className="text-sm">Failed</span>
                      </div>
                      <span className="font-mono text-sm font-medium" data-testid="text-queue-failed">{data.queue.failed.toLocaleString()}</span>
                    </div>
                    <div className="border-t pt-3 mt-3">
                      <div className="flex items-center justify-between">
                        <span className="text-sm font-medium">Total Received</span>
                        <span className="font-mono text-sm font-bold">{data.queue.totalReceived.toLocaleString()}</span>
                      </div>
                    </div>
                  </div>
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="pb-3">
                  <CardTitle className="text-base">Event Tracking</CardTitle>
                </CardHeader>
                <CardContent>
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <CheckCircle className="w-4 h-4 text-green-500" />
                        <span className="text-sm">Sent Events</span>
                      </div>
                      <span className="font-mono text-sm font-medium" data-testid="text-events-sent">{(data.events.sent || 0).toLocaleString()}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <CheckCircle className="w-4 h-4 text-emerald-500" />
                        <span className="text-sm">Delivered Events</span>
                      </div>
                      <span className="font-mono text-sm font-medium" data-testid="text-events-delivered">{(data.events.delivered || 0).toLocaleString()}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <Eye className="w-4 h-4 text-blue-500" />
                        <span className="text-sm">Opens</span>
                      </div>
                      <span className="font-mono text-sm font-medium" data-testid="text-events-opened">{(data.events.opened || 0).toLocaleString()}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <MousePointerClick className="w-4 h-4 text-purple-500" />
                        <span className="text-sm">Clicks</span>
                      </div>
                      <span className="font-mono text-sm font-medium" data-testid="text-events-clicked">{(data.events.clicked || 0).toLocaleString()}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <Ban className="w-4 h-4 text-red-500" />
                        <span className="text-sm">Bounces</span>
                      </div>
                      <span className="font-mono text-sm font-medium" data-testid="text-events-bounced">{(data.events.bounced || 0).toLocaleString()}</span>
                    </div>
                  </div>
                </CardContent>
              </Card>
            </div>

            {hourlyData.length > 0 && (
              <Card>
                <CardHeader className="pb-3">
                  <CardTitle className="text-base">Hourly Flow (Brain → MailForge)</CardTitle>
                </CardHeader>
                <CardContent>
                  <ResponsiveContainer width="100%" height={300}>
                    <BarChart data={hourlyData}>
                      <CartesianGrid strokeDasharray="3 3" className="stroke-muted" />
                      <XAxis dataKey="label" className="text-xs" />
                      <YAxis className="text-xs" />
                      <Tooltip
                        contentStyle={{ borderRadius: "8px", fontSize: "12px" }}
                      />
                      <Legend />
                      <Bar dataKey="received" fill="hsl(var(--chart-1))" name="Received" radius={[2, 2, 0, 0]} />
                      <Bar dataKey="sent" fill="hsl(var(--chart-2))" name="Sent" radius={[2, 2, 0, 0]} />
                      <Bar dataKey="failed" fill="hsl(var(--chart-5))" name="Failed" radius={[2, 2, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </CardContent>
              </Card>
            )}

            {providerData.length > 0 && (
              <Card>
                <CardHeader className="pb-3">
                  <CardTitle className="text-base">Provider Breakdown</CardTitle>
                </CardHeader>
                <CardContent>
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b">
                          <th className="text-left py-2 px-3 font-medium text-muted-foreground">Provider</th>
                          <th className="text-right py-2 px-3 font-medium text-muted-foreground">Sent</th>
                          <th className="text-right py-2 px-3 font-medium text-muted-foreground">Failed</th>
                          <th className="text-right py-2 px-3 font-medium text-muted-foreground">Queued</th>
                          <th className="text-right py-2 px-3 font-medium text-muted-foreground">Success Rate</th>
                        </tr>
                      </thead>
                      <tbody>
                        {providerData.map((p) => {
                          const total = p.sent + p.failed;
                          const rate = total > 0 ? ((p.sent / total) * 100).toFixed(1) : "N/A";
                          return (
                            <tr key={p.provider} className="border-b last:border-0" data-testid={`row-provider-${p.provider}`}>
                              <td className="py-2 px-3 font-medium">{p.provider}</td>
                              <td className="py-2 px-3 text-right font-mono">{p.sent.toLocaleString()}</td>
                              <td className="py-2 px-3 text-right font-mono">{p.failed.toLocaleString()}</td>
                              <td className="py-2 px-3 text-right font-mono">{p.queued.toLocaleString()}</td>
                              <td className="py-2 px-3 text-right">
                                {rate !== "N/A" ? (
                                  <Badge variant={Number(rate) >= 90 ? "secondary" : "destructive"}>
                                    {rate}%
                                  </Badge>
                                ) : (
                                  <span className="text-muted-foreground">-</span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </CardContent>
              </Card>
            )}

            {data.duplicates.length > 0 && (
              <Card>
                <CardHeader className="flex flex-row items-center justify-between gap-4 pb-3">
                  <CardTitle className="text-base">Duplicate Detection</CardTitle>
                  <Badge variant="secondary">{data.duplicates.length} combos</Badge>
                </CardHeader>
                <CardContent>
                  <p className="text-sm text-muted-foreground mb-3">
                    These recipient + campaign combinations were queued more than once.
                    This could indicate Brain sending duplicates.
                  </p>
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b">
                          <th className="text-left py-2 px-3 font-medium text-muted-foreground">Contact ID</th>
                          <th className="text-right py-2 px-3 font-medium text-muted-foreground">Campaign</th>
                          <th className="text-right py-2 px-3 font-medium text-muted-foreground">Times Queued</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.duplicates.map((d, i) => (
                          <tr key={i} className="border-b last:border-0" data-testid={`row-duplicate-${i}`}>
                            <td className="py-2 px-3 font-mono text-xs">#{d.contact_id}</td>
                            <td className="py-2 px-3 text-right">{d.campaign_id}</td>
                            <td className="py-2 px-3 text-right">
                              <Badge variant="destructive">{d.count}x</Badge>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </CardContent>
              </Card>
            )}

            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-base">Brain API Endpoints</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground mb-4">
                  Brain can call these endpoints to verify its data against MailForge.
                  All endpoints require the <code className="bg-muted px-1 py-0.5 rounded text-xs">x-api-key</code> header.
                </p>
                <div className="space-y-3">
                  <div className="p-3 rounded-md bg-muted/50" data-testid="api-endpoint-reconcile">
                    <div className="flex items-center gap-2 mb-1">
                      <Badge variant="secondary">POST</Badge>
                      <code className="text-xs font-mono">/api/v1/reconcile</code>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Brain sends its counts (sent, opened, clicked, bounced, failed).
                      MailForge compares and returns discrepancies with severity levels.
                    </p>
                  </div>
                  <div className="p-3 rounded-md bg-muted/50" data-testid="api-endpoint-snapshot">
                    <div className="flex items-center gap-2 mb-1">
                      <Badge variant="secondary">GET</Badge>
                      <code className="text-xs font-mono">/api/v1/reconcile/snapshot?hours=24</code>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Returns complete MailForge stats — queue status, events, hourly flow, correlation integrity, health alerts.
                    </p>
                  </div>
                  <div className="p-3 rounded-md bg-muted/50" data-testid="api-endpoint-verify-batch">
                    <div className="flex items-center gap-2 mb-1">
                      <Badge variant="secondary">POST</Badge>
                      <code className="text-xs font-mono">/api/v1/reconcile/verify-batch</code>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Brain sends up to 1,000 correlation IDs with expected statuses.
                      MailForge verifies each one and reports mismatches or missing items.
                    </p>
                  </div>
                </div>
              </CardContent>
            </Card>
          </>
        ) : null}
      </div>
    </div>
  );
}
