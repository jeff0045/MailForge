import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

type StatusVariant = "success" | "warning" | "error" | "info" | "neutral";

interface StatusBadgeProps {
  status: string;
  variant?: StatusVariant;
  className?: string;
}

const statusVariants: Record<string, StatusVariant> = {
  active: "success",
  online: "success",
  ready: "success",
  sent: "success",
  delivered: "success",
  verified: "success",
  warming: "warning",
  pending: "warning",
  queued: "warning",
  sending: "warning",
  scheduled: "warning",
  paused: "neutral",
  draft: "neutral",
  not_started: "neutral",
  offline: "error",
  failed: "error",
  bounced: "error",
  complained: "error",
  cancelled: "error",
  unsubscribed: "info",
  manual: "info",
};

const variantStyles: Record<StatusVariant, string> = {
  success: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border-emerald-500/30",
  warning: "bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-500/30",
  error: "bg-red-500/15 text-red-700 dark:text-red-400 border-red-500/30",
  info: "bg-blue-500/15 text-blue-700 dark:text-blue-400 border-blue-500/30",
  neutral: "bg-muted text-muted-foreground border-border",
};

export function StatusBadge({ status, variant, className }: StatusBadgeProps) {
  const resolvedVariant = variant || statusVariants[status.toLowerCase()] || "neutral";
  const displayStatus = status.replace(/_/g, " ").toUpperCase();

  return (
    <Badge
      variant="outline"
      className={cn(
        "text-[10px] font-medium uppercase tracking-wide px-2 py-0.5",
        variantStyles[resolvedVariant],
        className
      )}
      data-testid={`badge-status-${status.toLowerCase()}`}
    >
      {displayStatus}
    </Badge>
  );
}
