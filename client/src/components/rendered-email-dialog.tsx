import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Mail, AlertCircle } from "lucide-react";

interface RenderedEmailDetails {
  id: number;
  status: string;
  source?: string | null;
  nodeId?: number | null;
  attempts?: number | null;
  error?: string | null;
  sentAt?: string | null;
  createdAt?: string | null;
  campaignId?: number | null;
  contactId?: number | null;
  renderedSubject?: string | null;
  renderedHtml?: string | null;
  campaign?: {
    id: number;
    name: string;
    subject: string | null;
    fromName: string | null;
    fromEmail: string | null;
  } | null;
  contact?: {
    id: number;
    email: string;
  } | null;
  template?: {
    id: number;
    name: string;
    html: string | null;
  } | null;
}

export interface RenderedEmailDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Pass exactly one: queueId (preferred) OR correlationId. */
  queueId?: number | null;
  correlationId?: string | null;
}

/**
 * Strip tracking pixels and rewrite tracked links to neutral hashes so that
 * viewing an email in the admin UI does NOT auto-fire engagement events
 * against the recipient's record.
 */
function sanitizeForPreview(html: string): string {
  if (!html) return html;
  let out = html;
  // Remove 1x1 / hidden tracking pixels (img with width=1 or height=1, or src containing /open or /pixel or /track)
  out = out.replace(
    /<img\b[^>]*?(?:width\s*=\s*["']?1["']?|height\s*=\s*["']?1["']?|src\s*=\s*["'][^"']*\/(?:open|pixel|track|t\.gif|p\.gif)[^"']*["'])[^>]*>/gi,
    "<!-- tracking pixel removed -->",
  );
  // Neutralize click-tracking links: rewrite href to "#" but keep visual styling.
  // We match common tracking patterns rather than rewriting every link to avoid
  // breaking normal mailto:/anchor links.
  out = out.replace(
    /href\s*=\s*(["'])([^"']*\/(?:c|click|track|r|redirect|l)\/[^"']*)\1/gi,
    'href="#" data-original-href="$2" data-tracking-stripped="true"',
  );
  // Defense-in-depth: drop any <script>, inline event handlers (onerror/onload/...),
  // and javascript:/data:text/html URLs. The iframe is sandbox="" so even if these
  // slip through they cannot execute, but we still strip them so the same HTML is
  // safe to inspect raw.
  out = out.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  out = out.replace(/\son[a-z]+\s*=\s*"(?:[^"\\]|\\.)*"/gi, "");
  out = out.replace(/\son[a-z]+\s*=\s*'(?:[^'\\]|\\.)*'/gi, "");
  out = out.replace(/\son[a-z]+\s*=\s*[^\s>]+/gi, "");
  out = out.replace(/(href|src|action|formaction|xlink:href)\s*=\s*(["'])\s*(?:javascript|vbscript|data:text\/html)[^"']*\2/gi, '$1="#"');
  return out;
}

export function RenderedEmailDialog({
  open,
  onOpenChange,
  queueId,
  correlationId,
}: RenderedEmailDialogProps) {
  const url = useMemo(() => {
    if (queueId != null) return `/api/queue/${queueId}/details`;
    if (correlationId) return `/api/queue/by-correlation/${encodeURIComponent(correlationId)}`;
    return null;
  }, [queueId, correlationId]);

  const { data, isLoading, error } = useQuery<RenderedEmailDetails>({
    queryKey: ["rendered-email", queueId ?? null, correlationId ?? null],
    queryFn: async () => {
      if (!url) throw new Error("No queueId or correlationId provided");
      const res = await fetch(url, { credentials: "include", redirect: "follow" });
      if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
      return res.json();
    },
    enabled: open && !!url,
    staleTime: 60_000,
  });

  const subject = data?.renderedSubject || data?.campaign?.subject || "(no subject)";
  const rawHtml = data?.renderedHtml || data?.template?.html || "";
  const safeHtml = useMemo(() => sanitizeForPreview(rawHtml), [rawHtml]);
  const recipientEmail = data?.contact?.email || null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-3xl max-h-[85vh] overflow-y-auto"
        data-testid="dialog-rendered-email"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Mail className="h-5 w-5" />
            Rendered Email
            {data?.id ? (
              <Badge variant="outline" className="text-[10px] font-mono">#{data.id}</Badge>
            ) : null}
          </DialogTitle>
        </DialogHeader>

        {isLoading ? (
          <div className="space-y-3">
            <Skeleton className="h-5 w-2/3" />
            <Skeleton className="h-4 w-1/2" />
            <Skeleton className="h-72 w-full" />
          </div>
        ) : error ? (
          <div className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm">
            <AlertCircle className="h-4 w-4 mt-0.5 text-destructive shrink-0" />
            <div>
              <p className="font-medium text-destructive">Could not load email</p>
              <p className="text-xs text-muted-foreground mt-0.5" data-testid="text-rendered-email-error">
                {String((error as Error).message)}
              </p>
            </div>
          </div>
        ) : data ? (
          <div className="space-y-4">
            <div className="grid gap-2 text-sm">
              <div className="flex items-baseline gap-2">
                <span className="text-xs text-muted-foreground w-20 shrink-0">Subject</span>
                <span className="font-medium" data-testid="text-rendered-subject">{subject}</span>
              </div>
              <div className="flex items-baseline gap-2">
                <span className="text-xs text-muted-foreground w-20 shrink-0">To</span>
                <span className="font-mono text-xs" data-testid="text-rendered-to">
                  {recipientEmail || (data.contactId ? `Contact #${data.contactId}` : "—")}
                </span>
              </div>
              <div className="flex items-baseline gap-2">
                <span className="text-xs text-muted-foreground w-20 shrink-0">From</span>
                <span className="font-mono text-xs">
                  {data.campaign?.fromName
                    ? `${data.campaign.fromName} <${data.campaign.fromEmail}>`
                    : data.campaign?.fromEmail || "—"}
                </span>
              </div>
              <div className="flex items-baseline gap-2 flex-wrap">
                <span className="text-xs text-muted-foreground w-20 shrink-0">Meta</span>
                <Badge variant="outline" className="text-[10px]">{data.status}</Badge>
                {data.nodeId ? <Badge variant="outline" className="text-[10px]">node #{data.nodeId}</Badge> : null}
                {data.campaignId ? <Badge variant="outline" className="text-[10px]">campaign #{data.campaignId}</Badge> : null}
                <span className="text-[10px] text-muted-foreground">
                  {data.sentAt
                    ? `sent ${new Date(data.sentAt).toLocaleString()}`
                    : data.createdAt
                      ? `created ${new Date(data.createdAt).toLocaleString()}`
                      : ""}
                </span>
              </div>
            </div>

            {safeHtml ? (
              <div className="space-y-2">
                <p className="text-xs text-muted-foreground">
                  Tracking pixels and click-tracking links are stripped — viewing this will not register an open or click against the recipient.
                </p>
                <div className="border rounded-md overflow-hidden bg-white">
                  <iframe
                    srcDoc={safeHtml}
                    title="Rendered email body"
                    className="w-full border-0"
                    style={{ height: "560px" }}
                    sandbox=""
                    data-testid="iframe-rendered-email"
                  />
                </div>
              </div>
            ) : (
              <div className="border rounded-md p-6 text-center text-muted-foreground">
                <Mail className="h-8 w-8 mx-auto mb-2 opacity-50" />
                <p className="text-sm">No rendered HTML stored for this send.</p>
                <p className="text-xs mt-1">
                  This usually means the row was created before Brain started returning <code>renderedHtml</code>, or the send used a campaign-only template that wasn't preserved.
                </p>
              </div>
            )}
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
