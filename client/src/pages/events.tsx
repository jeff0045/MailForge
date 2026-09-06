import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { PageHeader } from "@/components/page-header";
import { DataTable } from "@/components/data-table";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { RefreshCw, Activity, Send, Eye, MousePointerClick, XCircle, AlertTriangle } from "lucide-react";
import type { Event } from "@shared/schema";
import { RenderedEmailDialog } from "@/components/rendered-email-dialog";

export default function EventsPage() {
  const [eventTypeFilter, setEventTypeFilter] = useState<string>("all");
  const [previewCorrelationId, setPreviewCorrelationId] = useState<string | null>(null);

  const { data: events, isLoading, refetch } = useQuery<Event[]>({
    queryKey: [
      eventTypeFilter !== "all"
        ? `/api/events?type=${encodeURIComponent(eventTypeFilter)}`
        : "/api/events",
    ],
  });

  const stats = events
    ? {
        sent: events.filter((e) => e.eventType === "sent").length,
        delivered: events.filter((e) => e.eventType === "delivered").length,
        opened: events.filter((e) => e.eventType === "opened").length,
        clicked: events.filter((e) => e.eventType === "clicked").length,
        bounced: events.filter((e) => e.eventType === "bounced").length,
        complained: events.filter((e) => e.eventType === "complained").length,
      }
    : { sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0, complained: 0 };

  const filteredEvents = eventTypeFilter === "all"
    ? events
    : events?.filter((e) => e.eventType === eventTypeFilter);

  const columns = [
    {
      key: "eventType",
      header: "Event",
      render: (event: Event) => <StatusBadge status={event.eventType} />,
    },
    {
      key: "provider",
      header: "Provider",
      render: (event: Event) => (
        <span className="text-xs font-mono uppercase bg-muted px-2 py-1 rounded">
          {event.provider || "system"}
        </span>
      ),
    },
    {
      key: "campaignId",
      header: "Campaign",
      render: (event: Event) => (
        <span className="text-sm">
          {event.campaignId ? `Campaign #${event.campaignId}` : "—"}
        </span>
      ),
    },
    {
      key: "contactId",
      header: "Contact",
      render: (event: Event) => (
        <span className="text-sm font-mono">
          {event.contactId ? `#${event.contactId}` : "—"}
        </span>
      ),
    },
    {
      key: "timestamp",
      header: "Time",
      render: (event: Event) => (
        <span className="text-sm text-muted-foreground">
          {new Date(event.timestamp).toLocaleString()}
        </span>
      ),
    },
    {
      key: "meta",
      header: "Details",
      render: (event: Event) => {
        const meta = event.meta as Record<string, unknown>;
        if (!meta || Object.keys(meta).length === 0) return "—";
        return (
          <span className="text-xs font-mono text-muted-foreground truncate max-w-[150px] block">
            {JSON.stringify(meta).slice(0, 50)}...
          </span>
        );
      },
    },
    {
      key: "preview",
      header: "",
      className: "w-[60px]",
      render: (event: Event) => {
        const meta = (event.meta || {}) as Record<string, unknown>;
        const cid = (meta.correlationId || meta["x-correlation-id"]) as string | undefined;
        if (!cid) return null;
        return (
          <Button
            variant="ghost"
            size="icon"
            onClick={(e) => { e.stopPropagation(); setPreviewCorrelationId(cid); }}
            data-testid={`button-preview-event-${event.id}`}
            title="View rendered email"
          >
            <Eye className="h-4 w-4" />
          </Button>
        );
      },
    },
  ];

  return (
    <div className="space-y-6 p-6">
      <PageHeader
        title="Events"
        description="Monitor email delivery events and engagement"
        actions={
          <Button variant="outline" onClick={() => refetch()} data-testid="button-refresh-events">
            <RefreshCw className="h-4 w-4 mr-2" />
            Refresh
          </Button>
        }
      />

      <div className="grid gap-4 sm:grid-cols-3 lg:grid-cols-6">
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-8 w-8 items-center justify-center rounded-md bg-blue-500/10">
                <Send className="h-4 w-4 text-blue-500" />
              </div>
              <div>
                <div className="text-xl font-bold" data-testid="text-sent-events">{stats.sent}</div>
                <p className="text-xs text-muted-foreground">Sent</p>
              </div>
            </div>
          </CardContent>
        </Card>
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-8 w-8 items-center justify-center rounded-md bg-emerald-500/10">
                <Activity className="h-4 w-4 text-emerald-500" />
              </div>
              <div>
                <div className="text-xl font-bold" data-testid="text-delivered-events">{stats.delivered}</div>
                <p className="text-xs text-muted-foreground">Delivered</p>
              </div>
            </div>
          </CardContent>
        </Card>
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-8 w-8 items-center justify-center rounded-md bg-purple-500/10">
                <Eye className="h-4 w-4 text-purple-500" />
              </div>
              <div>
                <div className="text-xl font-bold" data-testid="text-opened-events">{stats.opened}</div>
                <p className="text-xs text-muted-foreground">Opened</p>
              </div>
            </div>
          </CardContent>
        </Card>
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-8 w-8 items-center justify-center rounded-md bg-cyan-500/10">
                <MousePointerClick className="h-4 w-4 text-cyan-500" />
              </div>
              <div>
                <div className="text-xl font-bold" data-testid="text-clicked-events">{stats.clicked}</div>
                <p className="text-xs text-muted-foreground">Clicked</p>
              </div>
            </div>
          </CardContent>
        </Card>
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-8 w-8 items-center justify-center rounded-md bg-red-500/10">
                <XCircle className="h-4 w-4 text-red-500" />
              </div>
              <div>
                <div className="text-xl font-bold" data-testid="text-bounced-events">{stats.bounced}</div>
                <p className="text-xs text-muted-foreground">Bounced</p>
              </div>
            </div>
          </CardContent>
        </Card>
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-8 w-8 items-center justify-center rounded-md bg-amber-500/10">
                <AlertTriangle className="h-4 w-4 text-amber-500" />
              </div>
              <div>
                <div className="text-xl font-bold" data-testid="text-complained-events">{stats.complained}</div>
                <p className="text-xs text-muted-foreground">Complained</p>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      <div className="flex items-center gap-4">
        <Select value={eventTypeFilter} onValueChange={setEventTypeFilter}>
          <SelectTrigger className="w-[180px]" data-testid="select-event-filter">
            <SelectValue placeholder="Filter by type" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Events</SelectItem>
            <SelectItem value="sent">Sent</SelectItem>
            <SelectItem value="delivered">Delivered</SelectItem>
            <SelectItem value="opened">Opened</SelectItem>
            <SelectItem value="clicked">Clicked</SelectItem>
            <SelectItem value="bounced">Bounced</SelectItem>
            <SelectItem value="complained">Complained</SelectItem>
            <SelectItem value="unsubscribed">Unsubscribed</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <DataTable
        columns={columns}
        data={filteredEvents || []}
        isLoading={isLoading}
        getRowKey={(event) => event.id}
        emptyMessage="No events yet. Events will appear as emails are sent and tracked."
        emptyIcon={<Activity className="h-6 w-6 text-muted-foreground" />}
      />

      <RenderedEmailDialog
        open={previewCorrelationId !== null}
        onOpenChange={(o) => { if (!o) setPreviewCorrelationId(null); }}
        correlationId={previewCorrelationId}
      />
    </div>
  );
}
