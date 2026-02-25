import { useState, useEffect, useMemo } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { PageHeader } from "@/components/page-header";
import { DataTable } from "@/components/data-table";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  FormDescription,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { queryClient, apiRequest } from "@/lib/queryClient";
import {
  Plus,
  Mail,
  Send,
  Pause,
  Play,
  Trash2,
  MoreHorizontal,
  Users,
  MousePointerClick,
  Eye,
  Zap,
  Settings2,
  Pencil,
  Copy,
  Clock,
  Calendar,
  Image as ImageIcon,
  Check,
  BarChart3,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Slider } from "@/components/ui/slider";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Calendar as CalendarComponent } from "@/components/ui/calendar";
import { Calendar as CalendarIcon } from "lucide-react";
import type { Campaign, InsertCampaign, Template, Segment, List, Node, SendingDomain, NodeRoutingConfig, Brand } from "@shared/schema";

const getTierLabel = (tier: number | null | undefined) => {
  switch (tier) {
    case 1: return { label: "Tier 1", color: "bg-green-500/20 text-green-500" };
    case 2: return { label: "Tier 2", color: "bg-blue-500/20 text-blue-500" };
    default: return { label: "Tier 3", color: "bg-orange-500/20 text-orange-500" };
  }
};

const nodeConfigSchema = z.object({
  nodeId: z.number(),
  isActive: z.boolean(),
  weight: z.number().min(1).max(100),
  hourlyLimit: z.number().min(0),
});

const campaignFormSchema = z.object({
  name: z.string().min(1, "Campaign name is required"),
  brandId: z.number().optional(),
  subject: z.string().min(1, "Subject is required"),
  fromName: z.string().min(1, "From name is required"),
  fromEmail: z.string().email("Valid email required"),
  replyTo: z.string().email("Valid email required").optional().or(z.literal("")),
  templateId: z.coerce.number().optional(),
  segmentId: z.coerce.number().optional(),
  listId: z.coerce.number().optional(),
  listIds: z.array(z.number()).default([]),
  nodeIds: z.array(z.number()).min(1, "Select at least one node"),
  nodeConfig: z.array(nodeConfigSchema).default([]),
  routingStrategy: z.enum(["round_robin", "weighted"]).default("round_robin"),
  domainId: z.coerce.number({ required_error: "Select a domain" }),
  status: z.enum(["draft", "scheduled", "sending", "sent", "paused", "cancelled"]).default("draft"),
  heroImageStrategy: z.enum(["global", "per_brand"]).default("global"),
  heroImageUrl: z.string().optional().or(z.literal("")),
  brandHeroImages: z.record(z.string(), z.string()).default({}),
});

type CampaignFormValues = z.infer<typeof campaignFormSchema>;

export default function CampaignsPage() {
  const [isOpen, setIsOpen] = useState(false);
  const [editingCampaign, setEditingCampaign] = useState<Campaign | null>(null);
  const [scheduleDialogOpen, setScheduleDialogOpen] = useState(false);
  const [schedulingCampaign, setSchedulingCampaign] = useState<Campaign | null>(null);
  const [scheduleDate, setScheduleDate] = useState("");
  const [scheduleTime, setScheduleTime] = useState("09:00");
  const [repeatSchedule, setRepeatSchedule] = useState<"none" | "daily" | "weekly" | "monthly" | "specific_days">("none");
  const [repeatDays, setRepeatDays] = useState<string[]>([]);
  const [repeatInterval, setRepeatInterval] = useState<number>(1);
  const [repeatLimit, setRepeatLimit] = useState<number | undefined>(undefined);
  const [repeatEndDate, setRepeatEndDate] = useState<string>("");
  const [endType, setEndType] = useState<"never" | "after" | "on_date">("never");
  const [isTimezoneAware, setIsTimezoneAware] = useState(false);
  const [defaultTimezone, setDefaultTimezone] = useState("UTC");
  const [handleMissedWindow, setHandleMissedWindow] = useState<"send_now" | "wait_next_day">("wait_next_day");
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewData, setPreviewData] = useState<any>(null);
  const [pendingFormData, setPendingFormData] = useState<CampaignFormValues | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [nodeStatsOpen, setNodeStatsOpen] = useState(false);
  const [nodeStatsCampaign, setNodeStatsCampaign] = useState<Campaign | null>(null);
  const { toast } = useToast();

  const { data: campaigns, isLoading } = useQuery<Campaign[]>({
    queryKey: ["/api/campaigns"],
  });

  const { data: templates } = useQuery<Template[]>({
    queryKey: ["/api/templates"],
  });

  const { data: segments } = useQuery<Segment[]>({
    queryKey: ["/api/segments"],
  });

  const { data: lists } = useQuery<List[]>({
    queryKey: ["/api/lists"],
  });

  const { data: nodes } = useQuery<Node[]>({
    queryKey: ["/api/nodes"],
  });

  const { data: domains } = useQuery<SendingDomain[]>({
    queryKey: ["/api/domains"],
  });

  interface WarmupLimit {
    nodeId: number;
    name: string;
    warmupEnabled: boolean;
    warmupDay: number;
    dailyLimit: number;
    hourlyLimit: number;
    phase: string;
  }

  const { data: warmupLimits } = useQuery<WarmupLimit[]>({
    queryKey: ["/api/nodes/warmup-limits"],
  });

  const { data: brands } = useQuery<Brand[]>({
    queryKey: ["/api/brands"],
  });

  interface CampaignNodeStats {
    nodeId: number;
    nodeName: string;
    sent: number;
    opens: number;
    clicks: number;
    bounces: number;
    openRate: number;
    clickRate: number;
  }

  const { data: nodeStats, isLoading: nodeStatsLoading } = useQuery<CampaignNodeStats[]>({
    queryKey: ["/api/campaigns", nodeStatsCampaign?.id, "node-stats"],
    queryFn: async () => {
      if (!nodeStatsCampaign) return [];
      const res = await fetch(`/api/campaigns/${nodeStatsCampaign.id}/node-stats`);
      if (!res.ok) throw new Error("Failed to fetch node stats");
      return res.json();
    },
    enabled: !!nodeStatsCampaign && nodeStatsOpen,
  });

  const openNodeStatsDialog = (campaign: Campaign) => {
    setNodeStatsCampaign(campaign);
    setNodeStatsOpen(true);
  };

  const activeNodes = useMemo(() => nodes?.filter(n => n.status === "active") || [], [nodes]);
  const verifiedDomains = useMemo(() => domains?.filter(d => d.spfStatus === "verified" || d.dkimStatus === "verified") || [], [domains]);

  const form = useForm<CampaignFormValues>({
    resolver: zodResolver(campaignFormSchema),
    defaultValues: {
      name: "",
      brandId: undefined,
      subject: "",
      fromName: "",
      fromEmail: "",
      replyTo: "",
      nodeIds: [],
      nodeConfig: [],
      routingStrategy: "round_robin",
      domainId: undefined,
      status: "draft",
      heroImageStrategy: "global",
      heroImageUrl: "",
      brandHeroImages: {},
    },
  });

  // Watch hero image strategy for conditional rendering
  const watchedHeroImageStrategy = useWatch({ control: form.control, name: "heroImageStrategy" });
  const watchedBrandHeroImages = useWatch({ control: form.control, name: "brandHeroImages" });

  const watchedNodeIds = useWatch({ control: form.control, name: "nodeIds" });
  const watchedNodeConfig = useWatch({ control: form.control, name: "nodeConfig" });
  const watchedRoutingStrategy = useWatch({ control: form.control, name: "routingStrategy" });

  useEffect(() => {
    if (!activeNodes.length) return;
    const nodeIds = watchedNodeIds || [];
    if (nodeIds.length === 0) return;
    const currentConfig = form.getValues("nodeConfig") || [];
    const currentNodeIds = currentConfig.map(c => c.nodeId).sort().join(",");
    const newNodeIds = nodeIds.slice().sort((a, b) => a - b).join(",");
    if (currentNodeIds === newNodeIds) return;
    const newConfig: NodeRoutingConfig[] = nodeIds.map((nodeId) => {
      const existing = currentConfig.find((c) => c.nodeId === nodeId);
      const node = activeNodes.find((n) => n.id === nodeId);
      const wl = warmupLimits?.find((w) => w.nodeId === nodeId);
      if (existing) return existing;
      return {
        nodeId,
        isActive: true,
        weight: node?.tier === 1 ? 70 : node?.tier === 2 ? 20 : 10,
        hourlyLimit: wl ? wl.hourlyLimit : (node?.maxPerHour || 500),
      };
    });
    form.setValue("nodeConfig", newConfig);
  }, [watchedNodeIds, activeNodes, warmupLimits]);

  const createMutation = useMutation({
    mutationFn: (data: InsertCampaign) => apiRequest("POST", "/api/campaigns", data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/campaigns"] });
      setIsOpen(false);
      form.reset();
      toast({
        title: "Campaign created",
        description: "The campaign has been created as a draft. Use the actions menu to schedule or send it.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const updateStatusMutation = useMutation({
    mutationFn: ({ id, status, priority }: { id: number; status: string; priority?: number }) =>
      apiRequest("PATCH", `/api/campaigns/${id}`, { status, ...(priority !== undefined ? { priority } : {}) }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/campaigns"] });
      toast({
        title: "Campaign updated",
        description: "The campaign status has been updated.",
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiRequest("DELETE", `/api/campaigns/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/campaigns"] });
      toast({
        title: "Campaign deleted",
        description: "The campaign has been deleted.",
      });
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, data }: { id: number; data: Partial<InsertCampaign> }) =>
      apiRequest("PATCH", `/api/campaigns/${id}`, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/campaigns"] });
      setIsOpen(false);
      setEditingCampaign(null);
      form.reset();
      toast({
        title: "Campaign updated",
        description: "The campaign has been updated.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const duplicateMutation = useMutation({
    mutationFn: async (campaign: Campaign) => {
      return apiRequest("POST", `/api/campaigns/${campaign.id}/duplicate`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/campaigns"] });
      toast({
        title: "Campaign duplicated",
        description: "A copy of the campaign has been created as a draft.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const scheduleMutation = useMutation({
    mutationFn: ({ id, scheduledAt, sendTimeLocal, repeatSchedule, repeatDays, repeatInterval, repeatLimit, repeatEndDate, isTimezoneAware, defaultTimezone, handleMissedWindow }: {
      id: number;
      scheduledAt: string;
      sendTimeLocal?: string;
      repeatSchedule?: string;
      repeatDays?: string[];
      repeatInterval?: number;
      repeatLimit?: number;
      repeatEndDate?: string;
      isTimezoneAware?: boolean;
      defaultTimezone?: string;
      handleMissedWindow?: string;
    }) => apiRequest("POST", `/api/campaigns/${id}/schedule`, {
      scheduledAt,
      sendTimeLocal,
      repeatSchedule,
      repeatDays,
      repeatInterval,
      repeatLimit,
      repeatEndDate,
      isTimezoneAware,
      defaultTimezone,
      handleMissedWindow,
    }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/campaigns"] });
      setScheduleDialogOpen(false);
      setSchedulingCampaign(null);
      toast({
        title: "Campaign scheduled",
        description: "The campaign has been scheduled for sending.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const openEditDialog = (campaign: Campaign) => {
    setEditingCampaign(campaign);
    form.reset({
      name: campaign.name,
      brandId: campaign.brandId || undefined,
      subject: campaign.subject || "",
      fromName: campaign.fromName || "",
      fromEmail: campaign.fromEmail || "",
      replyTo: campaign.replyTo || "",
      templateId: campaign.templateId || undefined,
      segmentId: campaign.segmentId || undefined,
      listId: campaign.listId || undefined,
      listIds: campaign.listIds || [],
      nodeIds: campaign.nodeIds || [],
      nodeConfig: campaign.nodeConfig || [],
      routingStrategy: (campaign.routingStrategy as "round_robin" | "weighted") || "round_robin",
      domainId: campaign.domainId || undefined,
      status: campaign.status as any,
      heroImageStrategy: (campaign.heroImageStrategy as "global" | "per_brand") || "global",
      heroImageUrl: campaign.heroImageUrl || "",
      brandHeroImages: (campaign.brandHeroImages as Record<string, string>) || {},
    });
    setIsOpen(true);
  };

  const openScheduleDialog = (campaign: Campaign) => {
    setSchedulingCampaign(campaign);
    
    // Load existing schedule data if rescheduling
    if (campaign.status === "scheduled" && campaign.scheduledAt) {
      const scheduledDate = new Date(campaign.scheduledAt);
      setScheduleDate(scheduledDate.toISOString().split("T")[0]);
      setScheduleTime(campaign.sendTimeLocal || scheduledDate.toTimeString().slice(0, 5));
      setRepeatSchedule((campaign.repeatSchedule as "none" | "daily" | "weekly" | "monthly" | "specific_days") || "none");
      setRepeatDays(campaign.repeatDays || []);
      setRepeatInterval(campaign.repeatInterval || 1);
      setRepeatLimit(campaign.repeatLimit || undefined);
      setRepeatEndDate(campaign.repeatEndDate ? new Date(campaign.repeatEndDate).toISOString().split("T")[0] : "");
      setEndType(campaign.repeatLimit ? "after" : campaign.repeatEndDate ? "on_date" : "never");
      setIsTimezoneAware(campaign.isTimezoneAware || false);
      setDefaultTimezone(campaign.defaultTimezone || "UTC");
      setHandleMissedWindow((campaign.handleMissedWindow as "wait_next_day" | "send_now") || "wait_next_day");
    } else {
      // Reset to defaults for new scheduling
      setScheduleDate("");
      setScheduleTime("09:00");
      setRepeatSchedule("none");
      setRepeatDays([]);
      setRepeatInterval(1);
      setRepeatLimit(undefined);
      setRepeatEndDate("");
      setEndType("never");
      setIsTimezoneAware(false);
      setDefaultTimezone("UTC");
      setHandleMissedWindow("wait_next_day");
    }
    setScheduleDialogOpen(true);
  };

  const handleScheduleSubmit = () => {
    if (!schedulingCampaign || !scheduleDate) return;
    const scheduledAt = new Date(`${scheduleDate}T${scheduleTime}:00`).toISOString();
    scheduleMutation.mutate({
      id: schedulingCampaign.id,
      scheduledAt,
      sendTimeLocal: scheduleTime,
      repeatSchedule: repeatSchedule === "none" ? undefined : repeatSchedule,
      repeatDays: repeatDays.length > 0 ? repeatDays : undefined,
      repeatInterval: repeatInterval > 1 ? repeatInterval : undefined,
      repeatLimit: endType === "after" && repeatLimit ? repeatLimit : undefined,
      repeatEndDate: endType === "on_date" && repeatEndDate ? repeatEndDate : undefined,
      isTimezoneAware,
      defaultTimezone: isTimezoneAware ? defaultTimezone : undefined,
      handleMissedWindow: isTimezoneAware ? handleMissedWindow : undefined,
    });
  };

  const onSubmit = async (data: CampaignFormValues) => {
    const submitData: InsertCampaign = {
      ...data,
      replyTo: data.replyTo || undefined,
    };
    if (editingCampaign) {
      const { status, priority, ...editData } = submitData as any;
      updateMutation.mutate({ id: editingCampaign.id, data: editData });
    } else {
      // For new campaigns, show preview first
      if (!data.templateId) {
        toast({
          title: "Template required",
          description: "Please select a template to preview the campaign",
          variant: "destructive",
        });
        return;
      }
      
      setPreviewLoading(true);
      try {
        const response = await apiRequest("POST", "/api/campaigns/preview", {
          templateId: data.templateId,
          brandId: data.brandId,
          subject: data.subject,
          fromName: data.fromName,
          fromEmail: data.fromEmail,
          listId: data.listId,
        });
        const preview = await response.json();
        setPreviewData(preview);
        setPendingFormData(data);
        setPreviewOpen(true);
      } catch (error: any) {
        toast({
          title: "Preview failed",
          description: error.message || "Failed to generate preview",
          variant: "destructive",
        });
      } finally {
        setPreviewLoading(false);
      }
    }
  };

  const confirmCreateCampaign = () => {
    if (pendingFormData) {
      const submitData: InsertCampaign = {
        ...pendingFormData,
        replyTo: pendingFormData.replyTo || undefined,
      };
      createMutation.mutate(submitData);
      setPreviewOpen(false);
      setPendingFormData(null);
      setPreviewData(null);
    }
  };

  const openCampaignPreview = async (campaign: Campaign) => {
    if (!campaign.templateId) {
      toast({
        title: "No template",
        description: "This campaign has no template to preview",
        variant: "destructive",
      });
      return;
    }
    
    setPreviewLoading(true);
    try {
      const response = await apiRequest("POST", "/api/campaigns/preview", {
        templateId: campaign.templateId,
        brandId: campaign.brandId,
        subject: campaign.subject,
        fromName: campaign.fromName,
        fromEmail: campaign.fromEmail,
        listId: campaign.listId,
      });
      const preview = await response.json();
      setPreviewData(preview);
      setPendingFormData(null);
      setPreviewOpen(true);
    } catch (error: any) {
      toast({
        title: "Preview failed",
        description: error.message || "Failed to generate preview",
        variant: "destructive",
      });
    } finally {
      setPreviewLoading(false);
    }
  };

  const stats = campaigns
    ? {
        total: campaigns.length,
        draft: campaigns.filter((c) => c.status === "draft").length,
        sent: campaigns.filter((c) => c.status === "sent").length,
        sending: campaigns.filter((c) => c.status === "sending").length,
      }
    : { total: 0, draft: 0, sent: 0, sending: 0 };

  const columns = [
    {
      key: "name",
      header: "Campaign",
      render: (campaign: Campaign) => (
        <div className="flex items-center gap-3">
          <div className="flex h-8 w-8 items-center justify-center rounded-md bg-primary/10 text-primary">
            <Mail className="h-4 w-4" />
          </div>
          <div>
            <p className="font-medium">{campaign.name}</p>
            <p className="text-xs text-muted-foreground truncate max-w-[200px]">{campaign.subject}</p>
          </div>
        </div>
      ),
    },
    {
      key: "brand",
      header: "Brand",
      render: (campaign: Campaign) => {
        const brand = brands?.find(b => b.id === campaign.brandId);
        return (
          <div className="text-sm">
            {brand ? (
              <Badge variant="outline" className="font-normal">
                {brand.name}
              </Badge>
            ) : (
              <span className="text-muted-foreground">—</span>
            )}
          </div>
        );
      },
    },
    {
      key: "list",
      header: "List",
      render: (campaign: Campaign) => {
        const campaignLists = campaign.listIds && campaign.listIds.length > 0
          ? campaign.listIds.map(id => lists?.find(l => l.id === id)).filter(Boolean)
          : campaign.listId
          ? [lists?.find(l => l.id === campaign.listId)].filter(Boolean)
          : [];
        const totalContacts = campaignLists.reduce((sum, l) => sum + (l?.contactCount || 0), 0);
        return (
          <div className="text-sm">
            {campaignLists.length > 0 ? (
              <div>
                <span className="text-foreground">
                  {campaignLists.length === 1 
                    ? campaignLists[0]?.name 
                    : `${campaignLists.length} lists`}
                </span>
                {campaignLists.length > 1 && (
                  <span className="text-muted-foreground text-xs block">
                    {totalContacts.toLocaleString()} contacts
                  </span>
                )}
              </div>
            ) : (
              <span className="text-muted-foreground">—</span>
            )}
          </div>
        );
      },
    },
    {
      key: "scheduled",
      header: "Scheduled",
      render: (campaign: Campaign) => {
        if (!campaign.scheduledAt) {
          return <span className="text-muted-foreground text-sm">—</span>;
        }
        const date = new Date(campaign.scheduledAt);
        return (
          <div className="text-sm">
            <div className="font-medium">{date.toLocaleDateString("en-US", { month: "short", day: "numeric" })}</div>
            <div className="text-muted-foreground text-xs flex items-center gap-1">
              <Clock className="h-3 w-3" />
              {campaign.sendTimeLocal || date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}
              {campaign.isTimezoneAware && (
                <Badge variant="secondary" className="text-[10px] px-1 py-0 h-4 ml-1">TZ</Badge>
              )}
            </div>
          </div>
        );
      },
    },
    {
      key: "status",
      header: "Status",
      render: (campaign: Campaign) => (
        <div className="flex items-center gap-1">
          <StatusBadge status={campaign.status} />
          {(campaign as any).priority >= 10 && (
            <Badge variant="default" className="text-xs gap-0.5">
              <Zap className="h-3 w-3" />
              Priority
            </Badge>
          )}
        </div>
      ),
    },
    {
      key: "recipients",
      header: "Recipients",
      render: (campaign: Campaign) => (
        <div className="flex items-center gap-2">
          <Users className="h-4 w-4 text-muted-foreground" />
          <span className="text-sm">{(campaign.totalRecipients || 0).toLocaleString()}</span>
        </div>
      ),
    },
    {
      key: "sent",
      header: "Sent",
      render: (campaign: Campaign) => (
        <div className="text-sm">
          <span className="font-medium">{(campaign.sentCount || 0).toLocaleString()}</span>
          {campaign.totalRecipients ? (
            <span className="text-muted-foreground">
              {" "}
              ({Math.round(((campaign.sentCount || 0) / campaign.totalRecipients) * 100)}%)
            </span>
          ) : null}
        </div>
      ),
    },
    {
      key: "opens",
      header: "Opens",
      render: (campaign: Campaign) => (
        <div className="flex items-center gap-2">
          <Eye className="h-4 w-4 text-muted-foreground" />
          <span className="text-sm">
            {(campaign.openCount || 0).toLocaleString()}
            {campaign.sentCount ? (
              <span className="text-muted-foreground text-xs">
                {" "}
                ({Math.round(((campaign.openCount || 0) / campaign.sentCount) * 100)}%)
              </span>
            ) : null}
          </span>
        </div>
      ),
    },
    {
      key: "clicks",
      header: "Clicks",
      render: (campaign: Campaign) => (
        <div className="flex items-center gap-2">
          <MousePointerClick className="h-4 w-4 text-muted-foreground" />
          <span className="text-sm">
            {(campaign.clickCount || 0).toLocaleString()}
            {campaign.sentCount ? (
              <span className="text-muted-foreground text-xs">
                {" "}
                ({Math.round(((campaign.clickCount || 0) / campaign.sentCount) * 100)}%)
              </span>
            ) : null}
          </span>
        </div>
      ),
    },
    {
      key: "actions",
      header: "",
      className: "w-[50px]",
      render: (campaign: Campaign) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" data-testid={`button-campaign-actions-${campaign.id}`}>
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              onClick={() => openCampaignPreview(campaign)}
              data-testid={`button-preview-campaign-${campaign.id}`}
            >
              <Eye className="h-4 w-4 mr-2" />
              Preview
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => openEditDialog(campaign)}
              data-testid={`button-edit-campaign-${campaign.id}`}
            >
              <Pencil className="h-4 w-4 mr-2" />
              Edit
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => duplicateMutation.mutate(campaign)}
              data-testid={`button-duplicate-campaign-${campaign.id}`}
            >
              <Copy className="h-4 w-4 mr-2" />
              Duplicate
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => openNodeStatsDialog(campaign)}
              data-testid={`button-node-stats-campaign-${campaign.id}`}
            >
              <BarChart3 className="h-4 w-4 mr-2" />
              Node Stats
            </DropdownMenuItem>
            {campaign.status === "draft" && (
              <>
                <DropdownMenuItem
                  onClick={() => openScheduleDialog(campaign)}
                  data-testid={`button-schedule-campaign-${campaign.id}`}
                >
                  <Clock className="h-4 w-4 mr-2" />
                  Schedule
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => updateStatusMutation.mutate({ id: campaign.id, status: "sending" })}
                  data-testid={`button-send-campaign-${campaign.id}`}
                >
                  <Send className="h-4 w-4 mr-2" />
                  Send Now
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => updateStatusMutation.mutate({ id: campaign.id, status: "sending", priority: 10 })}
                  data-testid={`button-send-priority-campaign-${campaign.id}`}
                  className="text-primary"
                >
                  <Zap className="h-4 w-4 mr-2" />
                  Send Now (Priority)
                </DropdownMenuItem>
              </>
            )}
            {campaign.status === "scheduled" && (
              <>
                <DropdownMenuItem
                  onClick={() => openScheduleDialog(campaign)}
                  data-testid={`button-reschedule-campaign-${campaign.id}`}
                >
                  <Clock className="h-4 w-4 mr-2" />
                  Reschedule
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => updateStatusMutation.mutate({ id: campaign.id, status: "sending" })}
                  data-testid={`button-send-scheduled-campaign-${campaign.id}`}
                >
                  <Send className="h-4 w-4 mr-2" />
                  Send Now
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => updateStatusMutation.mutate({ id: campaign.id, status: "sending", priority: 10 })}
                  data-testid={`button-send-priority-scheduled-campaign-${campaign.id}`}
                  className="text-primary"
                >
                  <Zap className="h-4 w-4 mr-2" />
                  Send Now (Priority)
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => updateStatusMutation.mutate({ id: campaign.id, status: "draft" })}
                  data-testid={`button-unschedule-campaign-${campaign.id}`}
                >
                  <Pause className="h-4 w-4 mr-2" />
                  Unschedule (Back to Draft)
                </DropdownMenuItem>
              </>
            )}
            {campaign.status === "sending" && (
              <DropdownMenuItem
                onClick={() => updateStatusMutation.mutate({ id: campaign.id, status: "paused" })}
                data-testid={`button-pause-campaign-${campaign.id}`}
              >
                <Pause className="h-4 w-4 mr-2" />
                Pause
              </DropdownMenuItem>
            )}
            {campaign.status === "paused" && (
              <>
                <DropdownMenuItem
                  onClick={() => updateStatusMutation.mutate({ id: campaign.id, status: "sending" })}
                  data-testid={`button-resume-campaign-${campaign.id}`}
                >
                  <Play className="h-4 w-4 mr-2" />
                  Resume
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => updateStatusMutation.mutate({ id: campaign.id, status: "sending", priority: 10 })}
                  data-testid={`button-resume-priority-campaign-${campaign.id}`}
                  className="text-primary"
                >
                  <Zap className="h-4 w-4 mr-2" />
                  Resume (Priority)
                </DropdownMenuItem>
              </>
            )}
            <DropdownMenuItem
              onClick={() => deleteMutation.mutate(campaign.id)}
              className="text-destructive"
              data-testid={`button-delete-campaign-${campaign.id}`}
            >
              <Trash2 className="h-4 w-4 mr-2" />
              Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
  ];

  return (
    <div className="space-y-6 p-6">
      <PageHeader
        title="Campaigns"
        description="Create and manage your email campaigns"
        actions={
          <Dialog open={isOpen} onOpenChange={(open) => {
            setIsOpen(open);
            if (!open) {
              setEditingCampaign(null);
              form.reset();
            }
          }}>
            <DialogTrigger asChild>
              <Button data-testid="button-create-campaign">
                <Plus className="h-4 w-4 mr-2" />
                Create Campaign
              </Button>
            </DialogTrigger>
            <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
              <DialogHeader>
                <DialogTitle>{editingCampaign ? "Edit Campaign" : "Create Campaign"}</DialogTitle>
                <DialogDescription>
                  {editingCampaign ? "Update your email campaign settings" : "Set up a new email campaign"}
                </DialogDescription>
              </DialogHeader>
              <Form {...form}>
                <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
                  <FormField
                    control={form.control}
                    name="name"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Campaign Name</FormLabel>
                        <FormControl>
                          <Input placeholder="Black Friday Sale" {...field} data-testid="input-campaign-name" />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name="brandId"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Brand</FormLabel>
                        <Select
                          onValueChange={(value) => field.onChange(value ? parseInt(value) : undefined)}
                          value={field.value?.toString() || ""}
                        >
                          <FormControl>
                            <SelectTrigger data-testid="select-campaign-brand">
                              <SelectValue placeholder="Select brand for this campaign" />
                            </SelectTrigger>
                          </FormControl>
                          <SelectContent>
                            {brands?.map((brand) => (
                              <SelectItem key={brand.id} value={brand.id.toString()}>
                                {brand.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <FormDescription>
                          Brand assets (logo, colors, translations) will be injected into the template
                        </FormDescription>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name="subject"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Email Subject</FormLabel>
                        <FormControl>
                          <Input placeholder="Don't miss our biggest sale of the year!" {...field} data-testid="input-campaign-subject" />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <div className="grid grid-cols-2 gap-4">
                    <FormField
                      control={form.control}
                      name="fromName"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>From Name</FormLabel>
                          <FormControl>
                            <Input placeholder="Your Company" {...field} data-testid="input-campaign-from-name" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="fromEmail"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>From Email</FormLabel>
                          <FormControl>
                            <Input placeholder="hello@example.com" {...field} data-testid="input-campaign-from-email" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>
                  <FormField
                    control={form.control}
                    name="replyTo"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Reply-To Email (Optional)</FormLabel>
                        <FormControl>
                          <Input placeholder="support@example.com" {...field} data-testid="input-campaign-reply-to" />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <div className="grid grid-cols-2 gap-4">
                    <FormField
                      control={form.control}
                      name="templateId"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Template</FormLabel>
                          <Select onValueChange={field.onChange} value={field.value?.toString()}>
                            <FormControl>
                              <SelectTrigger data-testid="select-campaign-template">
                                <SelectValue placeholder="Select a template" />
                              </SelectTrigger>
                            </FormControl>
                            <SelectContent>
                              {templates?.map((template) => (
                                <SelectItem key={template.id} value={template.id.toString()}>
                                  {template.name}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="listIds"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Target Lists</FormLabel>
                          <div className="border rounded-md p-3 max-h-48 overflow-y-auto space-y-2" data-testid="select-campaign-lists">
                            {lists?.map((list) => {
                              const isSelected = field.value?.includes(list.id);
                              const totalContacts = field.value?.reduce((sum, id) => {
                                const l = lists?.find(x => x.id === id);
                                return sum + (l?.contactCount || 0);
                              }, 0) || 0;
                              return (
                                <div 
                                  key={list.id} 
                                  className={`flex items-center gap-2 p-2 rounded cursor-pointer hover-elevate ${isSelected ? 'bg-primary/10 border border-primary/30' : ''}`}
                                  onClick={() => {
                                    const newValue = isSelected
                                      ? field.value?.filter(id => id !== list.id) || []
                                      : [...(field.value || []), list.id];
                                    field.onChange(newValue);
                                  }}
                                  data-testid={`list-option-${list.id}`}
                                >
                                  <div className={`w-4 h-4 border rounded flex items-center justify-center ${isSelected ? 'bg-primary border-primary' : 'border-muted-foreground'}`}>
                                    {isSelected && <Check className="h-3 w-3 text-primary-foreground" />}
                                  </div>
                                  <span className="flex-1">{list.name}</span>
                                  <Badge variant="secondary">{list.contactCount || 0}</Badge>
                                </div>
                              );
                            })}
                          </div>
                          {field.value && field.value.length > 0 && (
                            <p className="text-xs text-muted-foreground mt-1">
                              {field.value.length} list(s) selected • {field.value.reduce((sum, id) => {
                                const l = lists?.find(x => x.id === id);
                                return sum + (l?.contactCount || 0);
                              }, 0).toLocaleString()} total contacts
                            </p>
                          )}
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>
                  <FormField
                    control={form.control}
                    name="domainId"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Sending Domain</FormLabel>
                        <Select onValueChange={field.onChange} value={field.value?.toString()}>
                          <FormControl>
                            <SelectTrigger data-testid="select-campaign-domain">
                              <SelectValue placeholder="Select sending domain" />
                            </SelectTrigger>
                          </FormControl>
                          <SelectContent>
                            {verifiedDomains.map((domain) => (
                              <SelectItem key={domain.id} value={domain.id.toString()}>
                                {domain.domain}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <div className="space-y-4 border rounded-lg p-4">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <Settings2 className="h-4 w-4 text-muted-foreground" />
                        <span className="font-medium">Smart Routing</span>
                      </div>
                      <FormField
                        control={form.control}
                        name="routingStrategy"
                        render={({ field }) => (
                          <div className="flex items-center gap-2">
                            <Label htmlFor="smart-routing" className="text-sm text-muted-foreground">
                              {field.value === "weighted" ? "Weighted" : "Round Robin"}
                            </Label>
                            <Switch
                              id="smart-routing"
                              checked={field.value === "weighted"}
                              onCheckedChange={(checked) => field.onChange(checked ? "weighted" : "round_robin")}
                              data-testid="switch-routing-strategy"
                            />
                          </div>
                        )}
                      />
                    </div>
                    
                    <FormField
                      control={form.control}
                      name="nodeIds"
                      render={({ field }) => (
                        <FormItem>
                          <div className="flex items-center justify-between">
                            <FormLabel>Sending Nodes</FormLabel>
                            {activeNodes.length > 0 && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => {
                                  const allNodeIds = activeNodes.map(n => n.id);
                                  const allSelected = allNodeIds.every(id => field.value?.includes(id));
                                  if (allSelected) {
                                    field.onChange([]);
                                  } else {
                                    field.onChange(allNodeIds);
                                  }
                                }}
                                data-testid="button-select-all-nodes"
                              >
                                {activeNodes.every(n => field.value?.includes(n.id)) ? "Deselect All" : "Select All"}
                              </Button>
                            )}
                          </div>
                          <div className="border rounded-md p-3 space-y-3 max-h-60 overflow-y-auto">
                            {activeNodes.length === 0 ? (
                              <p className="text-sm text-muted-foreground">No active nodes available</p>
                            ) : (
                              activeNodes.map((node) => {
                                const isSelected = field.value?.includes(node.id);
                                const tierInfo = getTierLabel(node.tier);
                                const nodeConf = watchedNodeConfig?.find((c) => c.nodeId === node.id);
                                
                                return (
                                  <div key={node.id} className={`rounded-md border p-3 ${isSelected ? "border-primary/50 bg-primary/5" : ""}`}>
                                    <div className="flex items-center justify-between">
                                      <div className="flex items-center space-x-2">
                                        <Checkbox
                                          id={`node-${node.id}`}
                                          checked={isSelected}
                                          onCheckedChange={(checked) => {
                                            const currentIds = field.value || [];
                                            if (checked) {
                                              field.onChange([...currentIds, node.id]);
                                            } else {
                                              field.onChange(currentIds.filter((id: number) => id !== node.id));
                                            }
                                          }}
                                          data-testid={`checkbox-node-${node.id}`}
                                        />
                                        <Label htmlFor={`node-${node.id}`} className="text-sm font-medium cursor-pointer">
                                          {node.name}
                                        </Label>
                                      </div>
                                      <div className="flex items-center gap-2">
                                        <Badge variant="outline" className={`text-xs ${tierInfo.color}`}>
                                          {tierInfo.label}
                                        </Badge>
                                        <Badge variant="outline" className="text-xs">
                                          {node.type.toUpperCase()}
                                        </Badge>
                                        {node.warmupEnabled && (
                                          <Badge variant="outline" className="text-xs bg-orange-500/20 text-orange-500 border-orange-500/30">
                                            Warmup
                                          </Badge>
                                        )}
                                      </div>
                                    </div>
                                    
                                    {isSelected && watchedRoutingStrategy === "weighted" && nodeConf && (
                                      <div className="mt-3 pt-3 border-t space-y-3">
                                        <div className="grid grid-cols-2 gap-4">
                                          <div className="space-y-2">
                                            <Label className="text-xs text-muted-foreground">Weight ({nodeConf.weight}%)</Label>
                                            <Slider
                                              value={[nodeConf.weight]}
                                              min={1}
                                              max={100}
                                              step={1}
                                              onValueChange={([value]) => {
                                                const config = form.getValues("nodeConfig");
                                                const updated = config.map((c) => 
                                                  c.nodeId === node.id ? { ...c, weight: value } : c
                                                );
                                                form.setValue("nodeConfig", updated);
                                              }}
                                              data-testid={`slider-weight-${node.id}`}
                                            />
                                          </div>
                                          <div className="space-y-2">
                                            <Label className="text-xs text-muted-foreground">Hourly Limit</Label>
                                            <Input
                                              type="number"
                                              value={nodeConf.hourlyLimit}
                                              onChange={(e) => {
                                                const config = form.getValues("nodeConfig");
                                                const updated = config.map((c) => 
                                                  c.nodeId === node.id ? { ...c, hourlyLimit: parseInt(e.target.value) || 0 } : c
                                                );
                                                form.setValue("nodeConfig", updated);
                                              }}
                                              className="h-8"
                                              data-testid={`input-hourly-limit-${node.id}`}
                                            />
                                            {(() => {
                                              const wl = warmupLimits?.find((w) => w.nodeId === node.id);
                                              if (wl && wl.warmupEnabled) {
                                                return (
                                                  <p className="text-xs text-muted-foreground">
                                                    Day {wl.warmupDay}: {wl.dailyLimit}/day = {wl.hourlyLimit}/hr ({wl.phase})
                                                  </p>
                                                );
                                              }
                                              return null;
                                            })()}
                                          </div>
                                        </div>
                                        <div className="flex items-center gap-2">
                                          <Switch
                                            checked={nodeConf.isActive}
                                            onCheckedChange={(checked) => {
                                              const config = form.getValues("nodeConfig");
                                              const updated = config.map((c) => 
                                                c.nodeId === node.id ? { ...c, isActive: checked } : c
                                              );
                                              form.setValue("nodeConfig", updated);
                                            }}
                                            data-testid={`switch-active-${node.id}`}
                                          />
                                          <Label className="text-xs">
                                            {nodeConf.isActive ? "Active" : "Paused"}
                                          </Label>
                                        </div>
                                      </div>
                                    )}
                                  </div>
                                );
                              })
                            )}
                          </div>
                          <FormDescription>
                            {watchedRoutingStrategy === "weighted" 
                              ? "Emails are distributed based on weight percentages. Higher weights receive more traffic."
                              : "Emails rotate evenly across selected nodes. Warmup-enabled nodes auto-pause at daily limits."}
                          </FormDescription>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>
                  
                  {/* Hero Image Strategy Section */}
                  <div className="space-y-4 border rounded-lg p-4">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <ImageIcon className="h-4 w-4 text-muted-foreground" />
                        <span className="font-medium">Hero Image Strategy</span>
                      </div>
                      <FormField
                        control={form.control}
                        name="heroImageStrategy"
                        render={({ field }) => (
                          <div className="flex items-center gap-2">
                            <Label className="text-sm text-muted-foreground">
                              {field.value === "per_brand" ? "Per Brand" : "Global"}
                            </Label>
                            <Switch
                              checked={field.value === "per_brand"}
                              onCheckedChange={(checked) => field.onChange(checked ? "per_brand" : "global")}
                              data-testid="switch-hero-image-strategy"
                            />
                          </div>
                        )}
                      />
                    </div>
                    
                    {watchedHeroImageStrategy === "global" ? (
                      <FormField
                        control={form.control}
                        name="heroImageUrl"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>Global Hero Image URL</FormLabel>
                            <FormControl>
                              <Input
                                placeholder="https://example.com/banner.webp"
                                {...field}
                                data-testid="input-global-hero-image"
                              />
                            </FormControl>
                            <FormDescription>
                              This image will be used for all brands in this campaign
                            </FormDescription>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    ) : (
                      <div className="space-y-3">
                        <Label className="text-sm font-medium">Per-Brand Hero Images</Label>
                        <p className="text-xs text-muted-foreground mb-2">
                          Set different hero images for each brand
                        </p>
                        {brands?.map((brand) => (
                          <div key={brand.id} className="flex items-center gap-3">
                            <div className="flex items-center gap-2 min-w-[120px]">
                              {brand.logoUrl && (
                                <img src={brand.logoUrl} alt={brand.name} className="h-5 w-5 rounded object-contain" />
                              )}
                              <span className="text-sm font-medium">{brand.name}</span>
                            </div>
                            <Input
                              placeholder={`Hero image URL for ${brand.name}`}
                              value={watchedBrandHeroImages?.[brand.name] || ""}
                              onChange={(e) => {
                                const current = form.getValues("brandHeroImages") || {};
                                form.setValue("brandHeroImages", {
                                  ...current,
                                  [brand.name]: e.target.value
                                });
                              }}
                              data-testid={`input-hero-image-${brand.name}`}
                              className="flex-1"
                            />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                  
                  <DialogFooter>
                    <Button type="button" variant="outline" onClick={() => setIsOpen(false)}>
                      Cancel
                    </Button>
                    <Button type="submit" disabled={previewLoading || createMutation.isPending || updateMutation.isPending} data-testid="button-submit-campaign">
                      {editingCampaign
                        ? (updateMutation.isPending ? "Updating..." : "Update Campaign")
                        : (previewLoading ? "Loading Preview..." : "Preview & Create Campaign")}
                    </Button>
                  </DialogFooter>
                </form>
              </Form>
            </DialogContent>
          </Dialog>
        }
      />

      <div className="grid gap-4 sm:grid-cols-4">
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="text-2xl font-bold">{stats.total}</div>
            <p className="text-xs text-muted-foreground">Total Campaigns</p>
          </CardContent>
        </Card>
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="text-2xl font-bold">{stats.draft}</div>
            <p className="text-xs text-muted-foreground">Drafts</p>
          </CardContent>
        </Card>
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="text-2xl font-bold">{stats.sending}</div>
            <p className="text-xs text-muted-foreground">Sending</p>
          </CardContent>
        </Card>
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="text-2xl font-bold">{stats.sent}</div>
            <p className="text-xs text-muted-foreground">Sent</p>
          </CardContent>
        </Card>
      </div>

      <DataTable
        columns={columns}
        data={campaigns || []}
        isLoading={isLoading}
        getRowKey={(campaign) => campaign.id}
        emptyMessage="No campaigns yet. Create your first email campaign."
        emptyIcon={<Mail className="h-6 w-6 text-muted-foreground" />}
      />

      <Dialog open={scheduleDialogOpen} onOpenChange={setScheduleDialogOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Schedule Campaign</DialogTitle>
            <DialogDescription>
              Set when this campaign should be sent
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>Date</Label>
                <Popover>
                  <PopoverTrigger asChild>
                    <Button
                      variant="outline"
                      className="w-full justify-start text-left font-normal"
                      data-testid="button-schedule-date"
                    >
                      <CalendarIcon className="mr-2 h-4 w-4" />
                      {scheduleDate ? new Date(scheduleDate + "T00:00:00").toLocaleDateString("en-US", { 
                        month: "short", 
                        day: "numeric", 
                        year: "numeric" 
                      }) : "Pick a date"}
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-auto p-0" align="start">
                    <CalendarComponent
                      mode="single"
                      selected={scheduleDate ? new Date(scheduleDate + "T00:00:00") : undefined}
                      onSelect={(date) => {
                        if (date) {
                          setScheduleDate(date.toISOString().split("T")[0]);
                        }
                      }}
                      disabled={(date) => date < new Date(new Date().setHours(0, 0, 0, 0))}
                      initialFocus
                    />
                  </PopoverContent>
                </Popover>
              </div>
              <div className="space-y-2">
                <Label>Time (Local)</Label>
                <Select value={scheduleTime} onValueChange={setScheduleTime}>
                  <SelectTrigger data-testid="select-schedule-time">
                    <Clock className="mr-2 h-4 w-4" />
                    <SelectValue placeholder="Select time" />
                  </SelectTrigger>
                  <SelectContent className="max-h-60">
                    {Array.from({ length: 48 }, (_, i) => {
                      const hour = Math.floor(i / 2);
                      const minute = i % 2 === 0 ? "00" : "30";
                      const time24 = `${hour.toString().padStart(2, "0")}:${minute}`;
                      const hour12 = hour === 0 ? 12 : hour > 12 ? hour - 12 : hour;
                      const ampm = hour < 12 ? "AM" : "PM";
                      const timeLabel = `${hour12}:${minute} ${ampm}`;
                      return (
                        <SelectItem key={time24} value={time24}>
                          {timeLabel}
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>
              </div>
            </div>
            
            <div className="space-y-2">
              <Label>Repeat Schedule</Label>
              <Select
                value={repeatSchedule}
                onValueChange={(v: "none" | "daily" | "weekly" | "monthly" | "specific_days") => setRepeatSchedule(v)}
              >
                <SelectTrigger data-testid="select-repeat-schedule">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">One-time send</SelectItem>
                  <SelectItem value="daily">Daily</SelectItem>
                  <SelectItem value="weekly">Weekly</SelectItem>
                  <SelectItem value="monthly">Monthly</SelectItem>
                  <SelectItem value="specific_days">Specific Days of Week</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {repeatSchedule !== "none" && repeatSchedule !== "specific_days" && (
              <div className="space-y-2">
                <Label>Repeat Every</Label>
                <div className="flex items-center gap-2">
                  <Input
                    type="number"
                    value={repeatInterval}
                    onChange={(e) => setRepeatInterval(Math.max(1, parseInt(e.target.value) || 1))}
                    min={1}
                    max={99}
                    className="w-20"
                    data-testid="input-repeat-interval"
                  />
                  <span className="text-sm text-muted-foreground">
                    {repeatSchedule === "daily" ? "day(s)" : repeatSchedule === "weekly" ? "week(s)" : "month(s)"}
                  </span>
                </div>
              </div>
            )}

            {repeatSchedule === "specific_days" && (
              <div className="space-y-2">
                <Label>Days of Week</Label>
                <div className="flex flex-wrap gap-2">
                  {["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"].map((day) => (
                    <Button
                      key={day}
                      type="button"
                      variant={repeatDays.includes(day) ? "default" : "outline"}
                      size="sm"
                      onClick={() => {
                        if (repeatDays.includes(day)) {
                          setRepeatDays(repeatDays.filter((d) => d !== day));
                        } else {
                          setRepeatDays([...repeatDays, day]);
                        }
                      }}
                      data-testid={`button-day-${day.toLowerCase()}`}
                    >
                      {day}
                    </Button>
                  ))}
                </div>
              </div>
            )}

            {repeatSchedule !== "none" && (
              <div className="space-y-3">
                <Label>End Condition</Label>
                <div className="space-y-2">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="endType"
                      checked={endType === "never"}
                      onChange={() => { setEndType("never"); setRepeatLimit(undefined); setRepeatEndDate(""); }}
                      className="h-4 w-4"
                    />
                    <span className="text-sm">Never ends (runs indefinitely)</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="endType"
                      checked={endType === "after"}
                      onChange={() => { setEndType("after"); setRepeatEndDate(""); }}
                      className="h-4 w-4"
                    />
                    <span className="text-sm">After</span>
                    {endType === "after" && (
                      <div className="flex items-center gap-2">
                        <Input
                          type="number"
                          value={repeatLimit || ""}
                          onChange={(e) => setRepeatLimit(e.target.value ? parseInt(e.target.value) : undefined)}
                          min={1}
                          max={999}
                          className="w-20"
                          data-testid="input-repeat-limit"
                        />
                        <span className="text-sm text-muted-foreground">occurrences</span>
                      </div>
                    )}
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="endType"
                      checked={endType === "on_date"}
                      onChange={() => { setEndType("on_date"); setRepeatLimit(undefined); }}
                      className="h-4 w-4"
                    />
                    <span className="text-sm">On date</span>
                    {endType === "on_date" && (
                      <Input
                        type="date"
                        value={repeatEndDate}
                        onChange={(e) => setRepeatEndDate(e.target.value)}
                        min={scheduleDate || new Date().toISOString().split("T")[0]}
                        className="w-40"
                        data-testid="input-repeat-end-date"
                      />
                    )}
                  </label>
                </div>
              </div>
            )}

            <div className="flex items-center justify-between rounded-md border p-3">
              <div className="space-y-0.5">
                <Label className="text-sm font-medium">Timezone-Aware Delivery</Label>
                <p className="text-xs text-muted-foreground">
                  Send at specified time in each contact's local timezone
                </p>
              </div>
              <Switch
                checked={isTimezoneAware}
                onCheckedChange={setIsTimezoneAware}
                data-testid="switch-timezone-aware"
              />
            </div>

            {isTimezoneAware && (
              <div className="space-y-2">
                <Label>Default Timezone</Label>
                <Select value={defaultTimezone} onValueChange={setDefaultTimezone}>
                  <SelectTrigger data-testid="select-default-timezone">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="UTC">UTC</SelectItem>
                    <SelectItem value="America/New_York">America/New_York (EST/EDT)</SelectItem>
                    <SelectItem value="America/Chicago">America/Chicago (CST/CDT)</SelectItem>
                    <SelectItem value="America/Denver">America/Denver (MST/MDT)</SelectItem>
                    <SelectItem value="America/Los_Angeles">America/Los_Angeles (PST/PDT)</SelectItem>
                    <SelectItem value="Europe/London">Europe/London (GMT/BST)</SelectItem>
                    <SelectItem value="Europe/Paris">Europe/Paris (CET/CEST)</SelectItem>
                    <SelectItem value="Europe/Berlin">Europe/Berlin (CET/CEST)</SelectItem>
                    <SelectItem value="Asia/Tokyo">Asia/Tokyo (JST)</SelectItem>
                    <SelectItem value="Asia/Shanghai">Asia/Shanghai (CST)</SelectItem>
                    <SelectItem value="Asia/Singapore">Asia/Singapore (SGT)</SelectItem>
                    <SelectItem value="Australia/Sydney">Australia/Sydney (AEST/AEDT)</SelectItem>
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  Used for contacts without a timezone set
                </p>
              </div>
            )}

            {isTimezoneAware && (
              <div className="space-y-2">
                <Label>If local time has passed</Label>
                <div className="space-y-2">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="missedWindow"
                      checked={handleMissedWindow === "wait_next_day"}
                      onChange={() => setHandleMissedWindow("wait_next_day")}
                      className="h-4 w-4"
                      data-testid="radio-wait-next-day"
                    />
                    <span className="text-sm">Wait until the next day</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="missedWindow"
                      checked={handleMissedWindow === "send_now"}
                      onChange={() => setHandleMissedWindow("send_now")}
                      className="h-4 w-4"
                      data-testid="radio-send-now"
                    />
                    <span className="text-sm">Send immediately</span>
                  </label>
                </div>
                <p className="text-xs text-muted-foreground">
                  Choose what happens when a contact's local time has already passed the scheduled time
                </p>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setScheduleDialogOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={handleScheduleSubmit}
              disabled={!scheduleDate || scheduleMutation.isPending}
              data-testid="button-confirm-schedule"
            >
              <Calendar className="h-4 w-4 mr-2" />
              {scheduleMutation.isPending ? "Scheduling..." : "Schedule Campaign"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Campaign Preview Dialog */}
      <Dialog open={previewOpen} onOpenChange={(open) => {
        setPreviewOpen(open);
        if (!open) {
          setPendingFormData(null);
          setPreviewData(null);
        }
      }}>
        <DialogContent className="max-w-4xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Eye className="h-5 w-5" />
              Campaign Preview
            </DialogTitle>
            <DialogDescription>
              Review your campaign before creating it
            </DialogDescription>
          </DialogHeader>
          
          {previewData && (
            <div className="space-y-6">
              {/* Campaign Details Summary */}
              <div className="grid grid-cols-2 gap-4 p-4 bg-muted/50 rounded-lg">
                <div className="space-y-3">
                  <div>
                    <p className="text-sm text-muted-foreground">Campaign Name</p>
                    <p className="font-medium">{pendingFormData?.name || "Untitled"}</p>
                  </div>
                  <div>
                    <p className="text-sm text-muted-foreground">Subject Line</p>
                    <p className="font-medium">{previewData.renderedSubject}</p>
                  </div>
                  <div>
                    <p className="text-sm text-muted-foreground">From</p>
                    <p className="font-medium">{previewData.fromName} &lt;{previewData.fromEmail}&gt;</p>
                  </div>
                </div>
                <div className="space-y-3">
                  {previewData.brand && (
                    <div>
                      <p className="text-sm text-muted-foreground">Brand</p>
                      <div className="flex items-center gap-2">
                        {previewData.brand.logoUrl && (
                          <img src={previewData.brand.logoUrl} alt="" className="h-6 w-6 rounded" />
                        )}
                        <span className="font-medium">{previewData.brand.name}</span>
                        {previewData.brand.primaryColor && (
                          <div 
                            className="w-4 h-4 rounded-full border" 
                            style={{ backgroundColor: previewData.brand.primaryColor }}
                          />
                        )}
                      </div>
                    </div>
                  )}
                  <div>
                    <p className="text-sm text-muted-foreground">Template</p>
                    <p className="font-medium">{previewData.template?.name}</p>
                  </div>
                  {previewData.list && (
                    <div>
                      <p className="text-sm text-muted-foreground">Target List</p>
                      <p className="font-medium">
                        {previewData.list.name} 
                        <Badge variant="secondary" className="ml-2">
                          {previewData.list.contactCount?.toLocaleString() || 0} contacts
                        </Badge>
                      </p>
                    </div>
                  )}
                </div>
              </div>

              {/* Sample Contact Notice */}
              <div className="flex items-center gap-2 text-sm text-muted-foreground bg-blue-500/10 p-3 rounded-lg">
                <Users className="h-4 w-4" />
                <span>
                  Preview rendered with sample contact: <strong>{previewData.sampleContact?.firstName} {previewData.sampleContact?.lastName}</strong> ({previewData.sampleContact?.email})
                </span>
              </div>

              {/* Email Preview Frame */}
              <div className="border rounded-lg overflow-hidden">
                <div className="bg-muted px-4 py-2 border-b flex items-center gap-2">
                  <Mail className="h-4 w-4" />
                  <span className="font-medium text-sm">Email Preview</span>
                </div>
                <div className="bg-white">
                  <iframe
                    srcDoc={previewData.renderedHtml}
                    title="Email Preview"
                    className="w-full border-0"
                    style={{ minHeight: "500px" }}
                    sandbox=""
                    data-testid="iframe-email-preview"
                  />
                </div>
              </div>
            </div>
          )}

          <DialogFooter className="gap-2">
            <Button
              variant="outline"
              onClick={() => {
                setPreviewOpen(false);
                setPendingFormData(null);
                setPreviewData(null);
              }}
              data-testid="button-preview-go-back"
            >
              {pendingFormData ? "Go Back" : "Close"}
            </Button>
            {pendingFormData && (
              <Button
                onClick={() => confirmCreateCampaign()}
                disabled={createMutation.isPending}
                data-testid="button-confirm-create-campaign"
              >
                <Send className="h-4 w-4 mr-2" />
                {createMutation.isPending ? "Creating..." : "Create as Draft"}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Node Stats Dialog */}
      <Dialog open={nodeStatsOpen} onOpenChange={(open) => {
        setNodeStatsOpen(open);
        if (!open) setNodeStatsCampaign(null);
      }}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <BarChart3 className="h-5 w-5" />
              Node Statistics - {nodeStatsCampaign?.name}
            </DialogTitle>
            <DialogDescription>
              Breakdown of sends, opens, and clicks by sending node
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            {nodeStatsLoading ? (
              <div className="flex items-center justify-center py-8">
                <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
              </div>
            ) : nodeStats && nodeStats.length > 0 ? (
              <div className="border rounded-lg overflow-hidden">
                <table className="w-full text-sm">
                  <thead className="bg-muted">
                    <tr>
                      <th className="text-left p-3 font-medium">Node</th>
                      <th className="text-right p-3 font-medium">Sent</th>
                      <th className="text-right p-3 font-medium">Opens</th>
                      <th className="text-right p-3 font-medium">Clicks</th>
                      <th className="text-right p-3 font-medium">Bounces</th>
                      <th className="text-right p-3 font-medium">Open Rate</th>
                      <th className="text-right p-3 font-medium">Click Rate</th>
                    </tr>
                  </thead>
                  <tbody>
                    {nodeStats.map((stat) => (
                      <tr key={stat.nodeId} className="border-t">
                        <td className="p-3 font-medium">{stat.nodeName}</td>
                        <td className="p-3 text-right">{stat.sent.toLocaleString()}</td>
                        <td className="p-3 text-right">{stat.opens.toLocaleString()}</td>
                        <td className="p-3 text-right">{stat.clicks.toLocaleString()}</td>
                        <td className="p-3 text-right">{stat.bounces.toLocaleString()}</td>
                        <td className="p-3 text-right">
                          <Badge variant={stat.openRate >= 3 ? "default" : "secondary"}>
                            {stat.openRate.toFixed(1)}%
                          </Badge>
                        </td>
                        <td className="p-3 text-right">
                          <Badge variant={stat.clickRate >= 1 ? "default" : "secondary"}>
                            {stat.clickRate.toFixed(1)}%
                          </Badge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot className="bg-muted font-medium">
                    <tr className="border-t">
                      <td className="p-3">Total</td>
                      <td className="p-3 text-right">{nodeStats.reduce((sum, s) => sum + s.sent, 0).toLocaleString()}</td>
                      <td className="p-3 text-right">{nodeStats.reduce((sum, s) => sum + s.opens, 0).toLocaleString()}</td>
                      <td className="p-3 text-right">{nodeStats.reduce((sum, s) => sum + s.clicks, 0).toLocaleString()}</td>
                      <td className="p-3 text-right">{nodeStats.reduce((sum, s) => sum + s.bounces, 0).toLocaleString()}</td>
                      <td className="p-3 text-right">
                        {(() => {
                          const totalSent = nodeStats.reduce((sum, s) => sum + s.sent, 0);
                          const totalOpens = nodeStats.reduce((sum, s) => sum + s.opens, 0);
                          return totalSent > 0 ? ((totalOpens / totalSent) * 100).toFixed(1) : '0.0';
                        })()}%
                      </td>
                      <td className="p-3 text-right">
                        {(() => {
                          const totalSent = nodeStats.reduce((sum, s) => sum + s.sent, 0);
                          const totalClicks = nodeStats.reduce((sum, s) => sum + s.clicks, 0);
                          return totalSent > 0 ? ((totalClicks / totalSent) * 100).toFixed(1) : '0.0';
                        })()}%
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            ) : (
              <div className="text-center py-8 text-muted-foreground">
                <BarChart3 className="h-12 w-12 mx-auto mb-4 opacity-50" />
                <p>No node statistics available for this campaign yet.</p>
                <p className="text-sm mt-1">Statistics will appear after emails are sent.</p>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setNodeStatsOpen(false)} data-testid="button-close-node-stats">
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
