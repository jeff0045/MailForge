import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Skeleton } from "@/components/ui/skeleton";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Search, RefreshCw, Code, Type, Eye } from "lucide-react";

type PromotionRow = {
  id: number;
  sendQueueId: number | null;
  campaignId: number | null;
  templateId: number | null;
  brandId: number | null;
  nodeId: number | null;
  contactId: number | null;
  recipientEmail: string;
  fromEmail: string | null;
  subject: string | null;
  provider: string | null;
  providerMessageId: string | null;
  sentAt: string;
  hasHtml: boolean;
  hasText: boolean;
};

type PromotionDetail = PromotionRow & { htmlBody: string | null; textBody: string | null };

function fmtTime(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleString();
  } catch {
    return iso;
  }
}

export default function PromotionsPage() {
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [previewMode, setPreviewMode] = useState<"rendered" | "html" | "text">("rendered");
  const [filterEmail, setFilterEmail] = useState("");
  const [filterCampaign, setFilterCampaign] = useState("");
  const [filterTemplate, setFilterTemplate] = useState("");
  const [sinceHours, setSinceHours] = useState<string>("168");
  const [limit] = useState(100);

  const qs = new URLSearchParams();
  if (filterEmail) qs.set("recipientEmail", filterEmail);
  if (filterCampaign) qs.set("campaignId", filterCampaign);
  if (filterTemplate) qs.set("templateId", filterTemplate);
  if (sinceHours && sinceHours !== "all") qs.set("sinceHours", sinceHours);
  qs.set("limit", String(limit));

  const listQuery = useQuery<{ rows: PromotionRow[]; total: number }>({
    queryKey: ["/api/promotions", filterEmail, filterCampaign, filterTemplate, sinceHours, limit],
    queryFn: async () => {
      const res = await fetch(`/api/promotions?${qs.toString()}`, { credentials: "include" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
    refetchInterval: 30_000,
  });

  const detailQuery = useQuery<PromotionDetail>({
    queryKey: ["/api/promotions", selectedId],
    queryFn: async () => {
      const res = await fetch(`/api/promotions/${selectedId}`, { credentials: "include" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
    enabled: selectedId !== null,
  });

  const rows = listQuery.data?.rows ?? [];

  return (
    <div className="flex flex-col h-full">
      <div className="px-6 pt-6 pb-4">
        <PageHeader
          title="Promotions Feed"
          description="Every email actually dispatched — full rendered HTML, subject, recipient, template. 30-day retention."
        />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] gap-4 px-6 pb-6 flex-1 min-h-0">
        {/* LEFT: list + filters */}
        <Card className="flex flex-col min-h-0">
          <CardContent className="p-4 flex flex-col gap-3 flex-1 min-h-0">
            <div className="grid grid-cols-2 gap-2">
              <div className="relative col-span-2">
                <Search className="absolute left-2 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                <Input
                  data-testid="input-filter-email"
                  placeholder="Filter by recipient email…"
                  value={filterEmail}
                  onChange={(e) => setFilterEmail(e.target.value)}
                  className="pl-8"
                />
              </div>
              <Input
                data-testid="input-filter-campaign"
                placeholder="Campaign ID"
                value={filterCampaign}
                onChange={(e) => setFilterCampaign(e.target.value.replace(/\D/g, ""))}
              />
              <Input
                data-testid="input-filter-template"
                placeholder="Template ID"
                value={filterTemplate}
                onChange={(e) => setFilterTemplate(e.target.value.replace(/\D/g, ""))}
              />
              <Select value={sinceHours} onValueChange={setSinceHours}>
                <SelectTrigger data-testid="select-since-hours">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="1">Last 1 hour</SelectItem>
                  <SelectItem value="24">Last 24 hours</SelectItem>
                  <SelectItem value="168">Last 7 days</SelectItem>
                  <SelectItem value="720">Last 30 days</SelectItem>
                  <SelectItem value="all">All retained</SelectItem>
                </SelectContent>
              </Select>
              <Button
                data-testid="button-refresh"
                variant="outline"
                onClick={() => listQuery.refetch()}
                disabled={listQuery.isFetching}
              >
                <RefreshCw className={`h-4 w-4 mr-2 ${listQuery.isFetching ? "animate-spin" : ""}`} />
                Refresh
              </Button>
            </div>

            <div className="flex items-center justify-between text-sm text-muted-foreground">
              <span data-testid="text-total">
                {listQuery.isLoading ? "Loading…" : `${listQuery.data?.total ?? 0} total · showing ${rows.length}`}
              </span>
            </div>

            <ScrollArea className="flex-1 min-h-0 -mx-1 px-1">
              {listQuery.isLoading ? (
                <div className="space-y-2">
                  {Array.from({ length: 8 }).map((_, i) => (
                    <Skeleton key={i} className="h-16 w-full" />
                  ))}
                </div>
              ) : rows.length === 0 ? (
                <div className="text-center py-12 text-muted-foreground text-sm">
                  No sends recorded yet for the selected filters.
                </div>
              ) : (
                <div className="space-y-1">
                  {rows.map((r) => (
                    <button
                      key={r.id}
                      data-testid={`row-promotion-${r.id}`}
                      onClick={() => setSelectedId(r.id)}
                      className={`w-full text-left p-3 rounded-md hover-elevate active-elevate-2 ${
                        selectedId === r.id ? "bg-accent" : ""
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="text-sm font-medium truncate" data-testid={`text-subject-${r.id}`}>
                            {r.subject || "(no subject)"}
                          </div>
                          <div className="text-xs text-muted-foreground truncate mt-0.5">
                            → {r.recipientEmail}
                          </div>
                        </div>
                        <div className="flex flex-col items-end gap-1 shrink-0">
                          {r.provider && (
                            <Badge variant="outline" className="text-xs">
                              {r.provider}
                            </Badge>
                          )}
                          <span className="text-xs text-muted-foreground whitespace-nowrap">
                            {fmtTime(r.sentAt)}
                          </span>
                        </div>
                      </div>
                      <div className="flex gap-2 mt-1.5 flex-wrap">
                        {r.campaignId && (
                          <Badge variant="secondary" className="text-xs">
                            campaign #{r.campaignId}
                          </Badge>
                        )}
                        {r.templateId && (
                          <Badge variant="secondary" className="text-xs">
                            template #{r.templateId}
                          </Badge>
                        )}
                        {r.brandId && (
                          <Badge variant="secondary" className="text-xs">
                            brand #{r.brandId}
                          </Badge>
                        )}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </ScrollArea>
          </CardContent>
        </Card>

        {/* RIGHT: preview panel */}
        <Card className="flex flex-col min-h-0">
          <CardContent className="p-4 flex flex-col gap-3 flex-1 min-h-0">
            {selectedId === null ? (
              <div className="flex-1 flex items-center justify-center text-muted-foreground text-sm">
                Select a send from the list to preview the rendered email.
              </div>
            ) : detailQuery.isLoading ? (
              <Skeleton className="flex-1 w-full" />
            ) : detailQuery.data ? (
              <>
                <div className="space-y-1">
                  <div className="text-sm font-semibold" data-testid="text-detail-subject">
                    {detailQuery.data.subject || "(no subject)"}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    From: <span data-testid="text-detail-from">{detailQuery.data.fromEmail || "—"}</span>
                  </div>
                  <div className="text-xs text-muted-foreground">
                    To: <span data-testid="text-detail-to">{detailQuery.data.recipientEmail}</span>
                  </div>
                  <div className="text-xs text-muted-foreground">
                    Sent: {fmtTime(detailQuery.data.sentAt)}
                    {detailQuery.data.providerMessageId && (
                      <> · msg-id: <span className="font-mono">{detailQuery.data.providerMessageId}</span></>
                    )}
                  </div>
                </div>

                <Tabs value={previewMode} onValueChange={(v) => setPreviewMode(v as any)} className="flex-1 flex flex-col min-h-0">
                  <TabsList>
                    <TabsTrigger value="rendered" data-testid="tab-rendered">
                      <Eye className="h-3.5 w-3.5 mr-1.5" /> Rendered
                    </TabsTrigger>
                    <TabsTrigger value="html" data-testid="tab-html">
                      <Code className="h-3.5 w-3.5 mr-1.5" /> HTML source
                    </TabsTrigger>
                    <TabsTrigger value="text" data-testid="tab-text">
                      <Type className="h-3.5 w-3.5 mr-1.5" /> Plain text
                    </TabsTrigger>
                  </TabsList>

                  <TabsContent value="rendered" className="flex-1 min-h-0 mt-2">
                    {detailQuery.data.htmlBody ? (
                      <iframe
                        data-testid="iframe-preview"
                        srcDoc={detailQuery.data.htmlBody}
                        sandbox=""
                        className="w-full h-full bg-white rounded-md border"
                        title="Rendered email preview"
                      />
                    ) : (
                      <div className="text-sm text-muted-foreground p-4">No HTML body recorded.</div>
                    )}
                  </TabsContent>
                  <TabsContent value="html" className="flex-1 min-h-0 mt-2">
                    <ScrollArea className="h-full rounded-md border bg-muted/30">
                      <pre className="p-3 text-xs font-mono whitespace-pre-wrap break-all" data-testid="text-html-source">
                        {detailQuery.data.htmlBody || "(empty)"}
                      </pre>
                    </ScrollArea>
                  </TabsContent>
                  <TabsContent value="text" className="flex-1 min-h-0 mt-2">
                    <ScrollArea className="h-full rounded-md border bg-muted/30">
                      <pre className="p-3 text-xs font-mono whitespace-pre-wrap" data-testid="text-plain-source">
                        {detailQuery.data.textBody || "(empty)"}
                      </pre>
                    </ScrollArea>
                  </TabsContent>
                </Tabs>
              </>
            ) : (
              <div className="text-sm text-destructive">Failed to load.</div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
