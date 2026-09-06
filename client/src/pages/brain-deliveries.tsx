import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { RenderedEmailDialog } from "@/components/rendered-email-dialog";
import {
  Send,
  Clock,
  CheckCircle,
  XCircle,
  RefreshCw,
  Server,
  Activity,
  Zap,
  AlertTriangle,
  ArrowUpDown,
  Eye,
} from "lucide-react";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  PieChart,
  Pie,
  Cell,
} from "recharts";

interface BrainDeliveriesData {
  allTime: Record<string, number>;
  today: Record<string, number>;
  providerBreakdown: { provider: string; count: number }[];
  nodeBreakdown: { nodeId: number; name: string; type: string; sentToday: number }[];
  nodeCapacity: { nodeId: number; name: string; type: string; sentToday: number; maxPerDay: number; remaining: number; status: string }[];
  recentDeliveries: {
    id: number;
    contact_id: number;
    campaign_id: number;
    node_id: number;
    status: string;
    provider_name: string;
    correlation_id: string;
    error: string;
    attempts: number;
    created_at: string;
    sent_at: string;
    recipient_email: string;
    subject: string;
  }[];
  hourlyTrend: {
    hour: string;
    sent: number;
    failed: number;
    bounced: number;
    pending: number;
    total: number;
  }[];
  worker: {
    isProcessing: boolean;
    pollIntervalMs: number;
    batchSize: number;
    maxConcurrent: number;
  };
  totalSentToday: number;
  totalCapacity: number;
}

const PROVIDER_COLORS: Record<string, string> = {
  smtp: "hsl(var(--chart-1))",
  ses: "hsl(var(--chart-2))",
  mailgun: "hsl(var(--chart-3))",
  sendgrid: "hsl(var(--chart-4))",
  unknown: "hsl(var(--chart-5))",
};

function maskEmail(email: string | null): string {
  if (!email) return "N/A";
  const [local, domain] = email.split("@");
  if (!domain) return email;
  return `${local.slice(0, 2)}***@${domain}`;
}

function StatusIcon({ status }: { status: string }) {
  switch (status) {
    case "sent":
    case "delivered":
      return <CheckCircle className="h-3.5 w-3.5 text-emerald-500" />;
    case "failed":
      return <XCircle className="h-3.5 w-3.5 text-red-500" />;
    case "bounced":
      return <AlertTriangle className="h-3.5 w-3.5 text-amber-500" />;
    case "queued":
    case "processing":
      return <Clock className="h-3.5 w-3.5 text-blue-500" />;
    default:
      return <Activity className="h-3.5 w-3.5 text-muted-foreground" />;
  }
}

function statusVariant(status: string): "default" | "secondary" | "destructive" | "outline" {
  switch (status) {
    case "sent":
    case "delivered":
      return "default";
    case "failed":
    case "bounced":
      return "destructive";
    case "queued":
    case "processing":
      return "secondary";
    default:
      return "outline";
  }
}

export default function BrainDeliveriesPage() {
  const [previewQueueId, setPreviewQueueId] = useState<number | null>(null);
  const { data, isLoading, refetch, isFetching } = useQuery<BrainDeliveriesData>({
    queryKey: ["/api/brain-deliveries"],
    refetchInterval: 10000,
  });

  if (isLoading) {
    return (
      <div className="space-y-6 p-6">
        <PageHeader title="Brain Deliveries" description="Loading..." />
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {[1, 2, 3, 4].map(i => (
            <Card key={i} className="overflow-visible">
              <CardContent className="p-4">
                <Skeleton className="h-16 w-full" />
              </CardContent>
            </Card>
          ))}
        </div>
      </div>
    );
  }

  const todayPending = (data?.today?.queued || 0) + (data?.today?.processing || 0);
  const todaySent = data?.today?.sent || 0;
  const todayFailed = data?.today?.failed || 0;
  const todayBounced = data?.today?.bounced || 0;
  const todayTotal = todayPending + todaySent + todayFailed + todayBounced;

  const allTimeSent = data?.allTime?.sent || 0;
  const allTimeFailed = data?.allTime?.failed || 0;
  const allTimePending = (data?.allTime?.queued || 0) + (data?.allTime?.processing || 0);

  const hourlyData = (data?.hourlyTrend || [])
    .map(h => ({
      ...h,
      hour: new Date(h.hour).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
    }))
    .reverse();

  const pieData = (data?.providerBreakdown || []).map(p => ({
    name: p.provider.toUpperCase(),
    value: p.count,
    color: PROVIDER_COLORS[p.provider] || PROVIDER_COLORS.unknown,
  }));

  return (
    <div className="space-y-6 p-6">
      <PageHeader
        title="Brain Deliveries"
        description="Monitor emails received from Brain API and their delivery status"
        actions={
          <Button
            variant="outline"
            onClick={() => refetch()}
            disabled={isFetching}
            data-testid="button-refresh-brain"
          >
            <RefreshCw className={`h-4 w-4 mr-2 ${isFetching ? "animate-spin" : ""}`} />
            Refresh
          </Button>
        }
      />

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-md bg-amber-500/10">
                <Clock className="h-5 w-5 text-amber-500" />
              </div>
              <div>
                <div className="text-2xl font-bold" data-testid="text-brain-pending">{todayPending}</div>
                <p className="text-xs text-muted-foreground">Pending Today</p>
              </div>
            </div>
          </CardContent>
        </Card>
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-md bg-emerald-500/10">
                <CheckCircle className="h-5 w-5 text-emerald-500" />
              </div>
              <div>
                <div className="text-2xl font-bold" data-testid="text-brain-sent">{todaySent.toLocaleString()}</div>
                <p className="text-xs text-muted-foreground">Sent Today</p>
              </div>
            </div>
          </CardContent>
        </Card>
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-md bg-red-500/10">
                <XCircle className="h-5 w-5 text-red-500" />
              </div>
              <div>
                <div className="text-2xl font-bold" data-testid="text-brain-failed">{todayFailed}</div>
                <p className="text-xs text-muted-foreground">Failed Today</p>
              </div>
            </div>
          </CardContent>
        </Card>
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-md bg-blue-500/10">
                <Send className="h-5 w-5 text-blue-500" />
              </div>
              <div>
                <div className="text-2xl font-bold" data-testid="text-brain-total">{allTimeSent.toLocaleString()}</div>
                <p className="text-xs text-muted-foreground">All-Time Sent</p>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2 overflow-visible">
          <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Hourly Trend (Last 24h)</CardTitle>
          </CardHeader>
          <CardContent>
            {hourlyData.length > 0 ? (
              <ResponsiveContainer width="100%" height={220}>
                <BarChart data={hourlyData}>
                  <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
                  <XAxis dataKey="hour" className="text-xs" tick={{ fontSize: 10 }} />
                  <YAxis className="text-xs" tick={{ fontSize: 10 }} />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: "hsl(var(--card))",
                      border: "1px solid hsl(var(--border))",
                      borderRadius: "6px",
                      fontSize: "12px",
                    }}
                  />
                  <Bar dataKey="sent" fill="hsl(var(--chart-1))" radius={[2, 2, 0, 0]} name="Sent" />
                  <Bar dataKey="failed" fill="hsl(var(--destructive))" radius={[2, 2, 0, 0]} name="Failed" />
                  <Bar dataKey="pending" fill="hsl(var(--chart-4))" radius={[2, 2, 0, 0]} name="Pending" />
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <div className="flex h-[220px] items-center justify-center text-sm text-muted-foreground">
                No hourly data available
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="overflow-visible">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium">Sent by Provider (Today)</CardTitle>
          </CardHeader>
          <CardContent>
            {pieData.length > 0 ? (
              <div className="flex flex-col items-center gap-4">
                <ResponsiveContainer width="100%" height={160}>
                  <PieChart>
                    <Pie
                      data={pieData}
                      dataKey="value"
                      nameKey="name"
                      cx="50%"
                      cy="50%"
                      outerRadius={60}
                      innerRadius={30}
                    >
                      {pieData.map((entry, index) => (
                        <Cell key={`cell-${index}`} fill={entry.color} />
                      ))}
                    </Pie>
                    <Tooltip
                      contentStyle={{
                        backgroundColor: "hsl(var(--card))",
                        border: "1px solid hsl(var(--border))",
                        borderRadius: "6px",
                        fontSize: "12px",
                      }}
                    />
                  </PieChart>
                </ResponsiveContainer>
                <div className="flex flex-wrap justify-center gap-3">
                  {pieData.map((entry) => (
                    <div key={entry.name} className="flex items-center gap-1.5 text-xs">
                      <div className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: entry.color }} />
                      <span className="text-muted-foreground">{entry.name}</span>
                      <span className="font-medium">{entry.value.toLocaleString()}</span>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="flex h-[200px] items-center justify-center text-sm text-muted-foreground">
                No provider data yet
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="overflow-visible">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium flex items-center gap-2">
              <Server className="h-4 w-4" />
              Node Capacity
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-3">
              {(data?.nodeCapacity || []).map((node) => {
                const pct = node.maxPerDay > 0 ? Math.round((node.sentToday / node.maxPerDay) * 100) : 0;
                return (
                  <div key={node.nodeId} className="space-y-1">
                    <div className="flex items-center justify-between gap-2 text-sm">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="font-medium truncate">{node.name}</span>
                        <Badge variant="outline" className="text-[10px] shrink-0">
                          {node.type.toUpperCase()}
                        </Badge>
                      </div>
                      <span className="text-xs text-muted-foreground shrink-0">
                        {node.sentToday.toLocaleString()} / {node.maxPerDay.toLocaleString()}
                      </span>
                    </div>
                    <div className="h-1.5 rounded-full bg-muted overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all ${
                          pct > 90 ? "bg-red-500" : pct > 70 ? "bg-amber-500" : "bg-emerald-500"
                        }`}
                        style={{ width: `${Math.min(pct, 100)}%` }}
                      />
                    </div>
                  </div>
                );
              })}
              {(data?.nodeCapacity || []).length === 0 && (
                <p className="text-sm text-muted-foreground text-center py-4">No active nodes</p>
              )}
            </div>
          </CardContent>
        </Card>

        <Card className="overflow-visible">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium flex items-center gap-2">
              <Zap className="h-4 w-4" />
              Worker Status
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-1">
                  <p className="text-xs text-muted-foreground">Status</p>
                  <div className="flex items-center gap-1.5">
                    <div className={`h-2 w-2 rounded-full ${data?.worker?.isProcessing ? "bg-emerald-500 animate-pulse" : "bg-muted-foreground"}`} />
                    <span className="text-sm font-medium" data-testid="text-worker-status">
                      {data?.worker?.isProcessing ? "Processing" : "Idle"}
                    </span>
                  </div>
                </div>
                <div className="space-y-1">
                  <p className="text-xs text-muted-foreground">Poll Interval</p>
                  <span className="text-sm font-medium">{(data?.worker?.pollIntervalMs || 0) / 1000}s</span>
                </div>
                <div className="space-y-1">
                  <p className="text-xs text-muted-foreground">Batch Size</p>
                  <span className="text-sm font-medium">{data?.worker?.batchSize || 0}</span>
                </div>
                <div className="space-y-1">
                  <p className="text-xs text-muted-foreground">Max Concurrent</p>
                  <span className="text-sm font-medium">{data?.worker?.maxConcurrent || 0}</span>
                </div>
              </div>
              <div className="border-t pt-3 space-y-2">
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="text-muted-foreground">Total Capacity</span>
                  <span className="font-medium">{(data?.totalCapacity || 0).toLocaleString()}/day</span>
                </div>
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="text-muted-foreground">Sent Today (All Sources)</span>
                  <span className="font-medium">{(data?.totalSentToday || 0).toLocaleString()}</span>
                </div>
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="text-muted-foreground">Remaining</span>
                  <span className="font-medium">{((data?.totalCapacity || 0) - (data?.totalSentToday || 0)).toLocaleString()}</span>
                </div>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      <Card className="overflow-visible">
        <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0 pb-2">
          <CardTitle className="text-sm font-medium flex items-center gap-2">
            <ArrowUpDown className="h-4 w-4" />
            Recent Brain Deliveries
          </CardTitle>
          <Badge variant="outline" className="text-[10px]">
            Last 50
          </Badge>
        </CardHeader>
        <CardContent>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left">
                  <th className="pb-2 pr-4 text-xs font-medium text-muted-foreground">Status</th>
                  <th className="pb-2 pr-4 text-xs font-medium text-muted-foreground">Recipient</th>
                  <th className="pb-2 pr-4 text-xs font-medium text-muted-foreground">Subject</th>
                  <th className="pb-2 pr-4 text-xs font-medium text-muted-foreground">Provider</th>
                  <th className="pb-2 pr-4 text-xs font-medium text-muted-foreground">Node</th>
                  <th className="pb-2 pr-4 text-xs font-medium text-muted-foreground">Attempts</th>
                  <th className="pb-2 pr-4 text-xs font-medium text-muted-foreground">Time</th>
                  <th className="pb-2 text-xs font-medium text-muted-foreground"></th>
                </tr>
              </thead>
              <tbody>
                {(data?.recentDeliveries || []).map((d) => (
                  <tr key={d.id} className="border-b last:border-0" data-testid={`row-brain-delivery-${d.id}`}>
                    <td className="py-2 pr-4">
                      <div className="flex items-center gap-1.5">
                        <StatusIcon status={d.status} />
                        <Badge variant={statusVariant(d.status)} className="text-[10px]">
                          {d.status}
                        </Badge>
                      </div>
                    </td>
                    <td className="py-2 pr-4">
                      <span className="font-mono text-xs">{maskEmail(d.recipient_email)}</span>
                    </td>
                    <td className="py-2 pr-4 max-w-[200px]">
                      <span className="text-xs truncate block">{d.subject || "N/A"}</span>
                    </td>
                    <td className="py-2 pr-4">
                      <span className="text-xs">{d.provider_name || "-"}</span>
                    </td>
                    <td className="py-2 pr-4">
                      <span className="text-xs text-muted-foreground">
                        {d.node_id ? `#${d.node_id}` : "-"}
                      </span>
                    </td>
                    <td className="py-2 pr-4">
                      <span className="text-xs">{d.attempts || 0}</span>
                    </td>
                    <td className="py-2 pr-4">
                      <span className="text-xs text-muted-foreground">
                        {d.sent_at
                          ? new Date(d.sent_at).toLocaleString()
                          : d.created_at
                            ? new Date(d.created_at).toLocaleString()
                            : "-"}
                      </span>
                    </td>
                    <td className="py-2">
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => setPreviewQueueId(d.id)}
                        data-testid={`button-preview-delivery-${d.id}`}
                        title="View rendered email"
                      >
                        <Eye className="h-4 w-4" />
                      </Button>
                    </td>
                  </tr>
                ))}
                {(data?.recentDeliveries || []).length === 0 && (
                  <tr>
                    <td colSpan={8} className="py-8 text-center text-muted-foreground">
                      No Brain deliveries found
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>

      <RenderedEmailDialog
        open={previewQueueId !== null}
        onOpenChange={(o) => { if (!o) setPreviewQueueId(null); }}
        queueId={previewQueueId}
      />
    </div>
  );
}
