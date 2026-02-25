import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { PageHeader } from "@/components/page-header";
import { DataTable } from "@/components/data-table";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { queryClient, apiRequest } from "@/lib/queryClient";
import {
  Send,
  RefreshCw,
  Pause,
  Play,
  Trash2,
  Clock,
  CheckCircle,
  XCircle,
} from "lucide-react";
import type { SendQueue, Campaign, Contact } from "@shared/schema";

interface SendQueueWithDetails extends SendQueue {
  campaign?: Campaign;
  contact?: Contact;
}

export default function QueuePage() {
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const { toast } = useToast();

  const queueUrl = statusFilter !== "all" ? `/api/queue?status=${statusFilter}` : "/api/queue";
  const { data: queue, isLoading, refetch } = useQuery<SendQueueWithDetails[]>({
    queryKey: ["/api/queue", statusFilter],
    queryFn: async () => {
      const res = await fetch(queueUrl, { credentials: "include" });
      if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
      return res.json();
    },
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

  const stats = queue
    ? {
        queued: queue.filter((q) => q.status === "queued").length,
        sending: queue.filter((q) => q.status === "sending").length,
        sent: queue.filter((q) => q.status === "sent").length,
        failed: queue.filter((q) => q.status === "failed").length,
      }
    : { queued: 0, sending: 0, sent: 0, failed: 0 };

  const filteredQueue = statusFilter === "all" 
    ? queue 
    : queue?.filter((q) => q.status === statusFilter);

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
      key: "scheduled",
      header: "Scheduled",
      render: (item: SendQueueWithDetails) => (
        <span className="text-xs text-muted-foreground">
          {item.scheduledSendTime
            ? new Date(item.scheduledSendTime).toLocaleString()
            : "Immediate"}
        </span>
      ),
    },
    {
      key: "attempts",
      header: "Attempts",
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
          {item.status === "failed" && (
            <Button
              variant="ghost"
              size="icon"
              onClick={() => retryMutation.mutate(item.id)}
              data-testid={`button-retry-${item.id}`}
            >
              <RefreshCw className="h-4 w-4" />
            </Button>
          )}
          {(item.status === "queued" || item.status === "failed") && (
            <Button
              variant="ghost"
              size="icon"
              onClick={() => cancelMutation.mutate(item.id)}
              data-testid={`button-cancel-${item.id}`}
            >
              <Trash2 className="h-4 w-4 text-destructive" />
            </Button>
          )}
        </div>
      ),
    },
  ];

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

      <div className="grid gap-4 sm:grid-cols-4">
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-md bg-amber-500/10">
                <Clock className="h-5 w-5 text-amber-500" />
              </div>
              <div>
                <div className="text-2xl font-bold" data-testid="text-queued-count">{stats.queued}</div>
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
                <div className="text-2xl font-bold" data-testid="text-sending-count">{stats.sending}</div>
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
                <div className="text-2xl font-bold" data-testid="text-sent-count">{stats.sent}</div>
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
                <div className="text-2xl font-bold" data-testid="text-failed-count">{stats.failed}</div>
                <p className="text-xs text-muted-foreground">Failed</p>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      <div className="flex items-center gap-4">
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
      </div>

      <DataTable
        columns={columns}
        data={filteredQueue || []}
        isLoading={isLoading}
        getRowKey={(item) => item.id}
        emptyMessage="No emails in the queue. Queue emails from a campaign."
        emptyIcon={<Send className="h-6 w-6 text-muted-foreground" />}
      />
    </div>
  );
}
