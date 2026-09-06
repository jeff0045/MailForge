import { useState, useMemo } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { PageHeader } from "@/components/page-header";
import { DataTable } from "@/components/data-table";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { queryClient, apiRequest } from "@/lib/queryClient";
import {
  Send,
  RefreshCw,
  Trash2,
  Clock,
  CheckCircle,
  XCircle,
  Mail,
  User,
  FileText,
  Eye,
  Calendar,
  BarChart3,
} from "lucide-react";
import type { SendQueue, Campaign, Contact } from "@shared/schema";

interface SendQueueWithDetails extends SendQueue {
  campaign?: Campaign;
  contact?: Contact;
}

interface QueueItemDetails extends SendQueue {
  renderedHtml?: string | null;
  renderedSubject?: string | null;
  campaign?: {
    id: number;
    name: string;
    subject: string | null;
    fromName: string | null;
    fromEmail: string | null;
    replyTo: string | null;
  } | null;
  contact?: {
    id: number;
    email: string;
    firstName: string | null;
    lastName: string | null;
    brandId: number | null;
  } | null;
  template?: {
    id: number;
    name: string;
    subject: string | null;
    html: string | null;
  } | null;
}

interface QueueSummary {
  total: number;
  byStatus: Record<string, number>;
  byCampaign: Array<{ name: string; total: number; sent: number; failed: number; queued: number; sending: number }>;
}

function formatDate(d: string | Date | null | undefined): string {
  if (!d) return "—";
  const date = new Date(d);
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function formatDateTime(d: string | Date | null | undefined): string {
  if (!d) return "—";
  const date = new Date(d);
  return date.toLocaleString("en-US", {
    month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit",
    hour12: true,
  });
}

function getTodayStr(): string {
  return new Date().toISOString().split("T")[0];
}

export default function QueuePage() {
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [dateFrom, setDateFrom] = useState<string>("");
  const [dateTo, setDateTo] = useState<string>("");
  const [selectedItemId, setSelectedItemId] = useState<number | null>(null);
  const { toast } = useToast();

  const queryParams = useMemo(() => {
    const params = new URLSearchParams();
    if (statusFilter !== "all") params.set("status", statusFilter);
    if (dateFrom) params.set("dateFrom", dateFrom);
    if (dateTo) params.set("dateTo", dateTo);
    return params.toString();
  }, [statusFilter, dateFrom, dateTo]);

  const queueUrl = `/api/queue${queryParams ? `?${queryParams}` : ""}`;
  const { data: queue, isLoading, refetch } = useQuery<SendQueueWithDetails[]>({
    queryKey: ["/api/queue", statusFilter, dateFrom, dateTo],
    queryFn: async () => {
      const res = await fetch(queueUrl, { credentials: "include" });
      if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
      return res.json();
    },
  });

  const summaryParams = useMemo(() => {
    const params = new URLSearchParams();
    if (dateFrom) params.set("dateFrom", dateFrom);
    if (dateTo) params.set("dateTo", dateTo);
    return params.toString();
  }, [dateFrom, dateTo]);

  const { data: summary } = useQuery<QueueSummary>({
    queryKey: ["/api/queue/summary", dateFrom, dateTo],
    queryFn: async () => {
      const url = `/api/queue/summary${summaryParams ? `?${summaryParams}` : ""}`;
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
      return res.json();
    },
  });

  const { data: itemDetails, isLoading: isLoadingDetails } = useQuery<QueueItemDetails>({
    queryKey: ["/api/queue", selectedItemId, "details"],
    queryFn: async () => {
      const res = await fetch(`/api/queue/${selectedItemId}/details`, { credentials: "include" });
      if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
      return res.json();
    },
    enabled: selectedItemId !== null,
  });

  const processQueueMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/queue/process"),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/queue"] });
      toast({
        title: "Queue processing started",
        description: "Emails are being sent in the background.",
      });
    },
  });

  const retryMutation = useMutation({
    mutationFn: (id: number) => apiRequest("POST", `/api/queue/${id}/retry`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/queue"] });
      toast({
        title: "Retry queued",
        description: "The email will be retried.",
      });
    },
  });

  const cancelMutation = useMutation({
    mutationFn: (id: number) => apiRequest("DELETE", `/api/queue/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/queue"] });
      toast({
        title: "Cancelled",
        description: "The email has been cancelled.",
      });
    },
  });

  const stats = summary
    ? {
        queued: summary.byStatus.queued || 0,
        sending: summary.byStatus.sending || 0,
        sent: summary.byStatus.sent || 0,
        failed: summary.byStatus.failed || 0,
        total: summary.total,
      }
    : { queued: 0, sending: 0, sent: 0, failed: 0, total: 0 };

  const columns = [
    {
      key: "id",
      header: "ID",
      className: "w-[80px]",
      render: (item: SendQueueWithDetails) => (
        <span className="text-xs font-mono text-muted-foreground">#{item.id}</span>
      ),
    },
    {
      key: "date",
      header: "Date",
      className: "w-[110px]",
      render: (item: SendQueueWithDetails) => (
        <span className="text-xs text-muted-foreground" data-testid={`text-date-${item.id}`}>
          {formatDateTime(item.sentAt || item.createdAt)}
        </span>
      ),
    },
    {
      key: "source",
      header: "Source",
      className: "w-[90px]",
      render: (item: SendQueueWithDetails) => (
        <Badge variant={item.source === "brain_api" ? "default" : "secondary"} data-testid={`badge-source-${item.id}`}>
          {item.source === "brain_api" ? "Brain" : "Campaign"}
        </Badge>
      ),
    },
    {
      key: "campaign",
      header: "Campaign",
      render: (item: SendQueueWithDetails) => (
        <div>
          <p className="text-sm font-medium">{item.campaign?.name || `Campaign #${item.campaignId}`}</p>
        </div>
      ),
    },
    {
      key: "recipient",
      header: "Recipient",
      render: (item: SendQueueWithDetails) => {
        const brainEmail = item.source === "brain_api" && item.brainPayload
          ? (typeof item.brainPayload === "string" ? JSON.parse(item.brainPayload) : item.brainPayload)?.recipientEmail
          : null;
        return (
          <span className="text-sm font-mono" data-testid={`text-recipient-${item.id}`}>
            {brainEmail || item.contact?.email || `Contact #${item.contactId}`}
          </span>
        );
      },
    },
    {
      key: "status",
      header: "Status",
      render: (item: SendQueueWithDetails) => <StatusBadge status={item.status} />,
    },
    {
      key: "attempts",
      header: "Attempts",
      className: "w-[80px]",
      render: (item: SendQueueWithDetails) => (
        <span className="text-sm">{item.attempts || 0}</span>
      ),
    },
    {
      key: "actions",
      header: "",
      className: "w-[100px]",
      render: (item: SendQueueWithDetails) => (
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            onClick={(e) => {
              e.stopPropagation();
              setSelectedItemId(item.id);
            }}
            data-testid={`button-view-${item.id}`}
          >
            <Eye className="h-4 w-4" />
          </Button>
          {item.status === "failed" && (
            <Button
              variant="ghost"
              size="icon"
              onClick={(e) => {
                e.stopPropagation();
                retryMutation.mutate(item.id);
              }}
              data-testid={`button-retry-${item.id}`}
            >
              <RefreshCw className="h-4 w-4" />
            </Button>
          )}
          {(item.status === "queued" || item.status === "failed") && (
            <Button
              variant="ghost"
              size="icon"
              onClick={(e) => {
                e.stopPropagation();
                cancelMutation.mutate(item.id);
              }}
              data-testid={`button-cancel-${item.id}`}
            >
              <Trash2 className="h-4 w-4 text-destructive" />
            </Button>
          )}
        </div>
      ),
    },
  ];

  const recipientEmail = itemDetails?.contact?.email
    || (itemDetails?.brainPayload as any)?.recipientEmail
    || null;
  const recipientName = itemDetails?.contact
    ? [itemDetails.contact.firstName, itemDetails.contact.lastName].filter(Boolean).join(" ") || null
    : null;
  const emailSubject = itemDetails?.renderedSubject || itemDetails?.campaign?.subject || itemDetails?.template?.subject || null;

  return (
    <div className="space-y-6 p-6">
      <PageHeader
        title="Send Queue"
        description="Monitor and manage your email send queue"
        actions={
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              onClick={() => refetch()}
              data-testid="button-refresh-queue"
            >
              <RefreshCw className="h-4 w-4 mr-2" />
              Refresh
            </Button>
            <Button
              onClick={() => processQueueMutation.mutate()}
              disabled={processQueueMutation.isPending}
              data-testid="button-process-queue"
            >
              <Send className="h-4 w-4 mr-2" />
              Process Queue
            </Button>
          </div>
        }
      />

      <div className="grid gap-4 sm:grid-cols-5">
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-md bg-muted">
                <BarChart3 className="h-5 w-5 text-muted-foreground" />
              </div>
              <div>
                <div className="text-2xl font-bold" data-testid="text-total-count">{stats.total.toLocaleString()}</div>
                <p className="text-xs text-muted-foreground">Total</p>
              </div>
            </div>
          </CardContent>
        </Card>
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-md bg-amber-500/10">
                <Clock className="h-5 w-5 text-amber-500" />
              </div>
              <div>
                <div className="text-2xl font-bold" data-testid="text-queued-count">{stats.queued.toLocaleString()}</div>
                <p className="text-xs text-muted-foreground">Queued</p>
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
                <div className="text-2xl font-bold" data-testid="text-sending-count">{stats.sending.toLocaleString()}</div>
                <p className="text-xs text-muted-foreground">Sending</p>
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
                <div className="text-2xl font-bold" data-testid="text-sent-count">{stats.sent.toLocaleString()}</div>
                <p className="text-xs text-muted-foreground">Sent</p>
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
                <div className="text-2xl font-bold" data-testid="text-failed-count">{stats.failed.toLocaleString()}</div>
                <p className="text-xs text-muted-foreground">Failed</p>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      <div className="flex items-center gap-4 flex-wrap">
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger className="w-[180px]" data-testid="select-queue-filter">
            <SelectValue placeholder="Filter by status" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Status</SelectItem>
            <SelectItem value="queued">Queued</SelectItem>
            <SelectItem value="sending">Sending</SelectItem>
            <SelectItem value="sent">Sent</SelectItem>
            <SelectItem value="failed">Failed</SelectItem>
          </SelectContent>
        </Select>

        <div className="flex items-center gap-2">
          <Calendar className="h-4 w-4 text-muted-foreground" />
          <Input
            type="date"
            value={dateFrom}
            onChange={(e) => setDateFrom(e.target.value)}
            className="w-[160px]"
            data-testid="input-date-from"
          />
          <span className="text-xs text-muted-foreground">to</span>
          <Input
            type="date"
            value={dateTo}
            onChange={(e) => setDateTo(e.target.value)}
            className="w-[160px]"
            data-testid="input-date-to"
          />
        </div>

        <Button
          variant="ghost"
          size="sm"
          onClick={() => { setDateFrom(getTodayStr()); setDateTo(getTodayStr()); }}
          data-testid="button-today"
        >
          Today
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            const d = new Date();
            d.setDate(d.getDate() - 7);
            setDateFrom(d.toISOString().split("T")[0]);
            setDateTo(getTodayStr());
          }}
          data-testid="button-last-7d"
        >
          Last 7 Days
        </Button>
        {(dateFrom || dateTo) && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => { setDateFrom(""); setDateTo(""); }}
            data-testid="button-clear-dates"
          >
            Clear Dates
          </Button>
        )}
      </div>

      {summary && summary.byCampaign.length > 0 && (
        <Card className="overflow-visible">
          <CardHeader className="flex flex-row items-center justify-between gap-2 pb-3">
            <CardTitle className="text-sm font-medium">Campaign Breakdown</CardTitle>
            <Badge variant="secondary">{summary.byCampaign.length} campaigns</Badge>
          </CardHeader>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-left">
                    <th className="px-4 py-2 font-medium text-muted-foreground">Campaign</th>
                    <th className="px-4 py-2 font-medium text-muted-foreground text-right">Total</th>
                    <th className="px-4 py-2 font-medium text-muted-foreground text-right">Sent</th>
                    <th className="px-4 py-2 font-medium text-muted-foreground text-right">Failed</th>
                    <th className="px-4 py-2 font-medium text-muted-foreground text-right">Queued</th>
                    <th className="px-4 py-2 font-medium text-muted-foreground text-right">Success Rate</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.byCampaign.map((c, i) => {
                    const successRate = c.total > 0 ? ((c.sent / c.total) * 100).toFixed(1) : "0.0";
                    return (
                      <tr key={i} className="border-b last:border-0" data-testid={`row-campaign-summary-${i}`}>
                        <td className="px-4 py-2 font-medium">{c.name}</td>
                        <td className="px-4 py-2 text-right">{c.total.toLocaleString()}</td>
                        <td className="px-4 py-2 text-right text-emerald-600 dark:text-emerald-400">{c.sent.toLocaleString()}</td>
                        <td className="px-4 py-2 text-right text-destructive">{c.failed > 0 ? c.failed.toLocaleString() : "—"}</td>
                        <td className="px-4 py-2 text-right text-amber-600 dark:text-amber-400">{c.queued > 0 ? c.queued.toLocaleString() : "—"}</td>
                        <td className="px-4 py-2 text-right">
                          <Badge variant={parseFloat(successRate) >= 90 ? "default" : parseFloat(successRate) >= 70 ? "secondary" : "destructive"}>
                            {successRate}%
                          </Badge>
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

      <DataTable
        columns={columns}
        data={queue || []}
        isLoading={isLoading}
        getRowKey={(item) => item.id}
        onRowClick={(item) => setSelectedItemId(item.id)}
        emptyMessage="No emails in the queue. Queue emails from a campaign."
        emptyIcon={<Send className="h-6 w-6 text-muted-foreground" />}
      />

      <Dialog open={selectedItemId !== null} onOpenChange={(open) => { if (!open) setSelectedItemId(null); }}>
        <DialogContent className="max-w-3xl max-h-[85vh] overflow-y-auto" data-testid="dialog-email-details">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Mail className="h-5 w-5" />
              Email Details — #{selectedItemId}
            </DialogTitle>
          </DialogHeader>

          {isLoadingDetails ? (
            <div className="space-y-4">
              <Skeleton className="h-6 w-full" />
              <Skeleton className="h-6 w-3/4" />
              <Skeleton className="h-40 w-full" />
            </div>
          ) : itemDetails ? (
            <div className="space-y-5">
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-3">
                  <div className="flex items-start gap-2">
                    <User className="h-4 w-4 mt-0.5 text-muted-foreground shrink-0" />
                    <div>
                      <p className="text-xs text-muted-foreground">Recipient</p>
                      <p className="text-sm font-medium" data-testid="text-detail-recipient">
                        {recipientName && <span>{recipientName} — </span>}
                        {recipientEmail || `Contact #${itemDetails.contactId}`}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-start gap-2">
                    <Mail className="h-4 w-4 mt-0.5 text-muted-foreground shrink-0" />
                    <div>
                      <p className="text-xs text-muted-foreground">Subject</p>
                      <p className="text-sm font-medium" data-testid="text-detail-subject">
                        {emailSubject || "No subject"}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-start gap-2">
                    <Send className="h-4 w-4 mt-0.5 text-muted-foreground shrink-0" />
                    <div>
                      <p className="text-xs text-muted-foreground">From</p>
                      <p className="text-sm font-medium" data-testid="text-detail-from">
                        {itemDetails.campaign?.fromName
                          ? `${itemDetails.campaign.fromName} <${itemDetails.campaign.fromEmail}>`
                          : itemDetails.campaign?.fromEmail || "N/A"}
                      </p>
                    </div>
                  </div>
                </div>
                <div className="space-y-3">
                  <div className="flex items-start gap-2">
                    <FileText className="h-4 w-4 mt-0.5 text-muted-foreground shrink-0" />
                    <div>
                      <p className="text-xs text-muted-foreground">Campaign</p>
                      <p className="text-sm font-medium" data-testid="text-detail-campaign">
                        {itemDetails.campaign?.name || `#${itemDetails.campaignId}`}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-start gap-2">
                    <Clock className="h-4 w-4 mt-0.5 text-muted-foreground shrink-0" />
                    <div>
                      <p className="text-xs text-muted-foreground">Status / Timing</p>
                      <div className="flex items-center gap-2 flex-wrap">
                        <StatusBadge status={itemDetails.status} />
                        <span className="text-xs text-muted-foreground">
                          {itemDetails.sentAt
                            ? `Sent ${new Date(itemDetails.sentAt).toLocaleString()}`
                            : `Created ${new Date(itemDetails.createdAt).toLocaleString()}`}
                        </span>
                      </div>
                    </div>
                  </div>
                  {itemDetails.error && (
                    <div className="flex items-start gap-2">
                      <XCircle className="h-4 w-4 mt-0.5 text-destructive shrink-0" />
                      <div>
                        <p className="text-xs text-muted-foreground">Error</p>
                        <p className="text-sm text-destructive" data-testid="text-detail-error">
                          {itemDetails.error}
                        </p>
                      </div>
                    </div>
                  )}
                  <div>
                    <p className="text-xs text-muted-foreground ml-6">
                      Node: {itemDetails.nodeId ? `#${itemDetails.nodeId}` : "Not assigned"} | 
                      Attempts: {itemDetails.attempts || 0} | 
                      Source: {itemDetails.source === "brain_api" ? "Brain" : "Campaign"}
                    </p>
                  </div>
                </div>
              </div>

              {(itemDetails.renderedHtml || itemDetails.template?.html) ? (
                <div className="space-y-2">
                  <div className="flex items-center gap-2 flex-wrap">
                    <Eye className="h-4 w-4 text-muted-foreground" />
                    <p className="text-sm font-medium">Email Preview</p>
                    {itemDetails.renderedHtml ? (
                      <span className="text-xs text-emerald-600 dark:text-emerald-400">(Rendered)</span>
                    ) : itemDetails.template?.name ? (
                      <span className="text-xs text-muted-foreground">({itemDetails.template.name})</span>
                    ) : null}
                  </div>
                  <div className="border rounded-md overflow-hidden bg-white">
                    <iframe
                      srcDoc={itemDetails.renderedHtml || itemDetails.template?.html || ""}
                      title="Email Preview"
                      className="w-full border-0"
                      style={{ height: "400px" }}
                      sandbox="allow-same-origin"
                      data-testid="iframe-email-preview"
                    />
                  </div>
                </div>
              ) : (
                <div className="border rounded-md p-6 text-center text-muted-foreground">
                  <Mail className="h-8 w-8 mx-auto mb-2 opacity-50" />
                  <p className="text-sm">No email template preview available</p>
                </div>
              )}
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
