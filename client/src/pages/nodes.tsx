import { useState, useMemo } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { PageHeader } from "@/components/page-header";
import { DataTable } from "@/components/data-table";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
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
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Calendar } from "@/components/ui/calendar";
import { useToast } from "@/hooks/use-toast";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { Plus, Server, Activity, Pause, Play, Trash2, MoreHorizontal, Edit, Flame, Network, Gauge, AlertCircle, CheckCircle2, Cloud, RefreshCw, Send, Mail, BarChart3, MousePointerClick, Eye, CalendarIcon, ChevronDown } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { format, startOfDay, endOfDay, subDays, startOfWeek, startOfMonth } from "date-fns";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { Node, InsertNode, PoolIp } from "@shared/schema";

const nodeFormSchema = z.object({
  name: z.string().min(1, "Name is required"),
  type: z.enum(["smtp", "http", "ses", "mailgun", "sendgrid"]),
  tier: z.coerce.number().min(1).max(3).default(3),
  host: z.string().optional(),
  port: z.coerce.number().optional(),
  username: z.string().optional(),
  password: z.string().optional(),
  apiKey: z.string().optional(),
  maxPerHour: z.coerce.number().min(0).default(0),
  maxPerDay: z.coerce.number().min(0).default(0),
  warmupEnabled: z.boolean().default(false),
  status: z.enum(["active", "paused", "offline", "warmup"]).default("active"),
});

type NodeFormValues = z.infer<typeof nodeFormSchema>;

const ipFormSchema = z.object({
  ipAddress: z.string().min(7, "Valid IP address required").regex(/^[\d.]+$/, "Must be a valid IPv4 address"),
  hostname: z.string().optional(),
  weight: z.coerce.number().min(0).max(100).default(100),
});

type IpFormValues = z.infer<typeof ipFormSchema>;

type DatePreset = "today" | "yesterday" | "last7days" | "last30days" | "thisWeek" | "thisMonth" | "allTime" | "custom";

interface DateRange {
  startDate: Date | undefined;
  endDate: Date | undefined;
}

function getDateRangeFromPreset(preset: DatePreset): DateRange {
  const now = new Date();
  const today = startOfDay(now);
  
  switch (preset) {
    case "today":
      return { startDate: today, endDate: endOfDay(now) };
    case "yesterday":
      const yesterday = subDays(today, 1);
      return { startDate: yesterday, endDate: endOfDay(yesterday) };
    case "last7days":
      return { startDate: subDays(today, 7), endDate: endOfDay(now) };
    case "last30days":
      return { startDate: subDays(today, 30), endDate: endOfDay(now) };
    case "thisWeek":
      return { startDate: startOfWeek(today, { weekStartsOn: 1 }), endDate: endOfDay(now) };
    case "thisMonth":
      return { startDate: startOfMonth(today), endDate: endOfDay(now) };
    case "allTime":
    default:
      return { startDate: undefined, endDate: undefined };
  }
}

const presetLabels: Record<DatePreset, string> = {
  today: "Today",
  yesterday: "Yesterday",
  last7days: "Last 7 Days",
  last30days: "Last 30 Days",
  thisWeek: "This Week",
  thisMonth: "This Month",
  allTime: "All Time",
  custom: "Custom Range",
};

export default function NodesPage() {
  const [isOpen, setIsOpen] = useState(false);
  const [editingNode, setEditingNode] = useState<Node | null>(null);
  const [ipManagerNode, setIpManagerNode] = useState<Node | null>(null);
  const [isAddIpOpen, setIsAddIpOpen] = useState(false);
  const [testEmailNode, setTestEmailNode] = useState<Node | null>(null);
  const [testEmailAddress, setTestEmailAddress] = useState("");
  const [datePreset, setDatePreset] = useState<DatePreset>("allTime");
  const [customDateRange, setCustomDateRange] = useState<DateRange>({ startDate: undefined, endDate: undefined });
  const [isDatePickerOpen, setIsDatePickerOpen] = useState(false);
  const { toast } = useToast();
  
  const dateRange = useMemo(() => {
    if (datePreset === "custom") {
      return customDateRange;
    }
    return getDateRangeFromPreset(datePreset);
  }, [datePreset, customDateRange]);

  const { data: nodes, isLoading } = useQuery<Node[]>({
    queryKey: ["/api/nodes"],
  });

  const { data: poolIps, isLoading: ipsLoading } = useQuery<PoolIp[]>({
    queryKey: [`/api/pool-ips?nodeId=${ipManagerNode?.id}`],
    enabled: !!ipManagerNode,
  });

  interface IpPoolStats {
    poolSize: number;
    totalDailyCapacity: number;
    usedToday: number;
    remainingToday: number;
    nodeStats: Array<{
      nodeId: number;
      name: string;
      ip: string;
      warmupDay: number;
      dailyLimit: number;
      sentToday: number;
      remaining: number;
      status: string;
      healthScore: number;
    }>;
  }

  const { data: ipPoolStats } = useQuery<IpPoolStats>({
    queryKey: ["/api/ip-pool/stats"],
    refetchInterval: 30000,
  });

  interface NodePerformanceStats {
    nodeId: number;
    nodeName: string;
    sent: number;
    opens: number;
    clicks: number;
    bounces: number;
    openRate: number;
    clickRate: number;
  }

  const performanceQueryKey = useMemo(() => {
    const params = new URLSearchParams();
    if (dateRange.startDate) {
      params.set("startDate", dateRange.startDate.toISOString());
    }
    if (dateRange.endDate) {
      params.set("endDate", dateRange.endDate.toISOString());
    }
    const queryString = params.toString();
    return `/api/nodes/stats/performance${queryString ? `?${queryString}` : ""}`;
  }, [dateRange.startDate, dateRange.endDate]);

  const { data: performanceStats, isLoading: isLoadingPerformance } = useQuery<NodePerformanceStats[]>({
    queryKey: [performanceQueryKey],
    refetchInterval: 60000,
  });

  const form = useForm<NodeFormValues>({
    resolver: zodResolver(nodeFormSchema),
    defaultValues: {
      name: "",
      type: "smtp",
      tier: 3,
      host: "",
      port: 25,
      username: "",
      password: "",
      apiKey: "",
      maxPerHour: 1000,
      maxPerDay: 10000,
      warmupEnabled: false,
      status: "active",
    },
  });

  const createMutation = useMutation({
    mutationFn: (data: InsertNode) => apiRequest("POST", "/api/nodes", data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/nodes"] });
      setIsOpen(false);
      form.reset();
      toast({
        title: "Node created",
        description: "The node has been created successfully.",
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
    mutationFn: ({ id, status }: { id: number; status: string }) =>
      apiRequest("PATCH", `/api/nodes/${id}`, { status }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/nodes"] });
      toast({
        title: "Status updated",
        description: "The node status has been updated.",
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiRequest("DELETE", `/api/nodes/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/nodes"] });
      toast({
        title: "Node deleted",
        description: "The node has been deleted.",
      });
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, ...data }: { id: number } & Partial<InsertNode>) =>
      apiRequest("PATCH", `/api/nodes/${id}`, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/nodes"] });
      setEditingNode(null);
      form.reset();
      toast({
        title: "Node updated",
        description: "The node has been updated successfully.",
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

  const ipForm = useForm<IpFormValues>({
    resolver: zodResolver(ipFormSchema),
    defaultValues: {
      ipAddress: "",
      hostname: "",
      weight: 100,
    },
  });

  const createIpMutation = useMutation({
    mutationFn: (data: IpFormValues) => 
      apiRequest("POST", "/api/pool-ips", { 
        ...data, 
        nodeId: ipManagerNode?.id,
        warmupStatus: "not_started",
        dailyLimit: 20,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [`/api/pool-ips?nodeId=${ipManagerNode?.id}`] });
      setIsAddIpOpen(false);
      ipForm.reset();
      toast({ title: "IP added", description: "The IP has been added to the pool." });
    },
    onError: (error: Error) => {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    },
  });

  const deleteIpMutation = useMutation({
    mutationFn: (id: number) => apiRequest("DELETE", `/api/pool-ips/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [`/api/pool-ips?nodeId=${ipManagerNode?.id}`] });
      toast({ title: "IP removed", description: "The IP has been removed from the pool." });
    },
  });

  const updateIpMutation = useMutation({
    mutationFn: ({ id, ...data }: { id: number } & Partial<PoolIp>) =>
      apiRequest("PATCH", `/api/pool-ips/${id}`, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [`/api/pool-ips?nodeId=${ipManagerNode?.id}`] });
      toast({ title: "IP updated", description: "The IP settings have been updated." });
    },
  });

  const startWarmupMutation = useMutation({
    mutationFn: (id: number) => apiRequest("POST", `/api/pool-ips/${id}/warmup/start`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [`/api/pool-ips?nodeId=${ipManagerNode?.id}`] });
      toast({ title: "Warmup started", description: "IP warmup has been initiated." });
    },
  });

  const pauseWarmupMutation = useMutation({
    mutationFn: (id: number) => apiRequest("POST", `/api/pool-ips/${id}/warmup/pause`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [`/api/pool-ips?nodeId=${ipManagerNode?.id}`] });
      toast({ title: "Warmup paused", description: "IP warmup has been paused." });
    },
  });

  const resumeWarmupMutation = useMutation({
    mutationFn: (id: number) => apiRequest("POST", `/api/pool-ips/${id}/warmup/resume`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [`/api/pool-ips?nodeId=${ipManagerNode?.id}`] });
      toast({ title: "Warmup resumed", description: "IP warmup has been resumed (dropped back 3 days)." });
    },
  });

  const verifyPtrMutation = useMutation({
    mutationFn: (id: number) => apiRequest("POST", `/api/pool-ips/${id}/verify-ptr`),
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: [`/api/pool-ips?nodeId=${ipManagerNode?.id}`] });
      if (data.success) {
        toast({ 
          title: "PTR Valid",
          description: data.message || `PTR record verified successfully`,
        });
      } else {
        toast({ 
          title: data.ptrStatus === "invalid" ? "PTR Mismatch" : "PTR Missing",
          description: data.message || `PTR status: ${data.ptrStatus}`,
          variant: "destructive"
        });
      }
    },
    onError: (error: Error) => {
      toast({ title: "PTR Check Failed", description: error.message, variant: "destructive" });
    },
  });

  const syncHostingerIpsMutation = useMutation({
    mutationFn: () => 
      apiRequest("POST", `/api/nodes/${ipManagerNode?.id}/sync-hostinger-ips`, {}),
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: [`/api/pool-ips?nodeId=${ipManagerNode?.id}`] });
      if (data.added > 0) {
        toast({ 
          title: "IPs Synced from Hostinger", 
          description: `Added ${data.added} IP(s). ${data.skipped} already existed.`
        });
      } else if (data.skipped > 0) {
        toast({ 
          title: "IPs Already Synced", 
          description: `All ${data.skipped} IP(s) from VPS already exist in the pool.`
        });
      } else {
        toast({ 
          title: "No IPs Found", 
          description: "No IPv4 addresses found on the Hostinger VPS.",
          variant: "destructive"
        });
      }
    },
    onError: (error: Error) => {
      toast({ 
        title: "Sync Failed", 
        description: error.message, 
        variant: "destructive" 
      });
    },
  });

  const nodePoolIps = poolIps?.filter(ip => ip.nodeId === ipManagerNode?.id) || [];

  const sendTestEmailMutation = useMutation({
    mutationFn: (nodeId: number) => 
      apiRequest("POST", `/api/send/test`, { 
        to: testEmailAddress, 
        nodeId,
        subject: `Test Email from ${testEmailNode?.name || 'MailForge'}`,
      }),
    onSuccess: async (response) => {
      const data = await response.json();
      setTestEmailNode(null);
      setTestEmailAddress("");
      if (data.success) {
        toast({ 
          title: "Test Email Sent!", 
          description: `Email sent successfully via ${testEmailNode?.name}. Check your inbox at ${testEmailAddress}.`
        });
      } else {
        toast({ 
          title: "Send Failed", 
          description: data.error || "Failed to send test email",
          variant: "destructive"
        });
      }
    },
    onError: (error: Error) => {
      setTestEmailNode(null);
      setTestEmailAddress("");
      toast({ 
        title: "Send Failed", 
        description: error.message, 
        variant: "destructive" 
      });
    },
  });

  const openEditDialog = (node: Node) => {
    setEditingNode(node);
    form.reset({
      name: node.name,
      type: node.type as NodeFormValues["type"],
      tier: node.tier || 3,
      host: node.host || "",
      port: node.port || 25,
      username: node.username || "",
      // Audit fix #5 follow-up (Qwen3-Max 2026-05-13): secrets are write-only.
      // /api/nodes responses no longer include password/apiKey/dkimPrivateKey
      // (only hasPassword/hasApiKey booleans). Pre-fix, these fields fell back
      // to "" and a PATCH from the edit dialog wiped the stored credential.
      // Now: leave blank → onSubmit strips empty strings → no overwrite.
      password: "",
      apiKey: "",
      maxPerHour: node.maxPerHour || 1000,
      maxPerDay: node.maxPerDay || 10000,
      warmupEnabled: node.warmupEnabled || false,
      status: node.status as NodeFormValues["status"],
    });
  };

  const closeDialog = () => {
    setIsOpen(false);
    setEditingNode(null);
    form.reset();
  };

  const onSubmit = (data: NodeFormValues) => {
    if (editingNode) {
      // Audit fix #5 follow-up (Qwen3-Max 2026-05-13): strip empty secret
      // fields so blank inputs in the edit dialog do NOT overwrite the
      // stored password/apiKey. Only send the field when the user typed
      // something new (rotation flow).
      const { password, apiKey, ...rest } = data;
      const patch: Partial<NodeFormValues> = { ...rest };
      if (typeof password === "string" && password.length > 0) patch.password = password;
      if (typeof apiKey === "string" && apiKey.length > 0) patch.apiKey = apiKey;
      updateMutation.mutate({ id: editingNode.id, ...patch } as any);
    } else {
      createMutation.mutate(data as InsertNode);
    }
  };

  const columns = [
    {
      key: "name",
      header: "Name",
      render: (node: Node) => (
        <div className="flex items-center gap-3">
          <div className="flex h-8 w-8 items-center justify-center rounded-md bg-primary/10 text-primary">
            <Server className="h-4 w-4" />
          </div>
          <div>
            <p className="font-medium">{node.name}</p>
            <p className="text-xs text-muted-foreground font-mono">{node.host || "N/A"}</p>
          </div>
        </div>
      ),
    },
    {
      key: "type",
      header: "Type",
      render: (node: Node) => (
        <span className="text-xs font-mono uppercase bg-muted px-2 py-1 rounded">
          {node.type}
        </span>
      ),
    },
    {
      key: "tier",
      header: "Tier",
      render: (node: Node) => {
        const tier = node.tier || 3;
        const tierLabels = {
          1: { label: "T1", color: "text-green-600 bg-green-500/10" },
          2: { label: "T2", color: "text-blue-600 bg-blue-500/10" },
          3: { label: "T3", color: "text-orange-600 bg-orange-500/10" },
        };
        const t = tierLabels[tier as 1 | 2 | 3];
        return (
          <span className={`text-xs font-medium px-2 py-1 rounded ${t.color}`}>
            {t.label}
          </span>
        );
      },
    },
    {
      key: "status",
      header: "Status",
      render: (node: Node) => <StatusBadge status={node.status} />,
    },
    {
      key: "throughput",
      header: "Throughput",
      render: (node: Node) => (
        <div className="text-sm">
          <span className="font-medium">{node.sentThisHour?.toLocaleString() || 0}</span>
          <span className="text-muted-foreground"> / {node.maxPerHour?.toLocaleString() || 0} hr</span>
        </div>
      ),
    },
    {
      key: "sentToday",
      header: "Today",
      render: (node: Node) => (
        <div className="text-sm">
          <span className="font-medium">{node.sentToday?.toLocaleString() || 0}</span>
          <span className="text-muted-foreground"> / {node.maxPerDay?.toLocaleString() || 0}</span>
        </div>
      ),
    },
    {
      key: "actions",
      header: "",
      className: "w-[50px]",
      render: (node: Node) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" data-testid={`button-node-actions-${node.id}`}>
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              onClick={() => openEditDialog(node)}
              data-testid={`button-edit-node-${node.id}`}
            >
              <Edit className="h-4 w-4 mr-2" />
              Edit
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => setTestEmailNode(node)}
              data-testid={`button-test-node-${node.id}`}
            >
              <Send className="h-4 w-4 mr-2" />
              Send Test Email
            </DropdownMenuItem>
            {node.type === "smtp" && (
              <DropdownMenuItem
                onClick={() => setIpManagerNode(node)}
                data-testid={`button-manage-ips-${node.id}`}
              >
                <Network className="h-4 w-4 mr-2" />
                Manage IPs
              </DropdownMenuItem>
            )}
            {node.status === "active" ? (
              <DropdownMenuItem
                onClick={() => updateStatusMutation.mutate({ id: node.id, status: "paused" })}
                data-testid={`button-pause-node-${node.id}`}
              >
                <Pause className="h-4 w-4 mr-2" />
                Pause
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem
                onClick={() => updateStatusMutation.mutate({ id: node.id, status: "active" })}
                data-testid={`button-activate-node-${node.id}`}
              >
                <Play className="h-4 w-4 mr-2" />
                Activate
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              onClick={() => deleteMutation.mutate(node.id)}
              className="text-destructive"
              data-testid={`button-delete-node-${node.id}`}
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
        title="Nodes"
        description="Manage your SMTP and API worker nodes"
        actions={
          <Dialog open={isOpen} onOpenChange={setIsOpen}>
            <DialogTrigger asChild>
              <Button data-testid="button-add-node">
                <Plus className="h-4 w-4 mr-2" />
                Add Node
              </Button>
            </DialogTrigger>
            <DialogContent className="max-w-lg">
              <DialogHeader>
                <DialogTitle>Add Node</DialogTitle>
                <DialogDescription>
                  Configure a new SMTP or API worker node
                </DialogDescription>
              </DialogHeader>
              <Form {...form}>
                <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
                  <FormField
                    control={form.control}
                    name="name"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Name</FormLabel>
                        <FormControl>
                          <Input placeholder="Production VPS 1" {...field} data-testid="input-node-name" />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <div className="grid grid-cols-2 gap-4">
                    <FormField
                      control={form.control}
                      name="type"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Type</FormLabel>
                          <Select onValueChange={field.onChange} defaultValue={field.value}>
                            <FormControl>
                              <SelectTrigger data-testid="select-node-type">
                                <SelectValue placeholder="Select node type" />
                              </SelectTrigger>
                            </FormControl>
                            <SelectContent>
                              <SelectItem value="smtp">SMTP (Postfix/Postal)</SelectItem>
                              <SelectItem value="http">HTTP Worker</SelectItem>
                              <SelectItem value="ses">AWS SES</SelectItem>
                              <SelectItem value="mailgun">Mailgun</SelectItem>
                              <SelectItem value="sendgrid">SendGrid</SelectItem>
                            </SelectContent>
                          </Select>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="tier"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Tier</FormLabel>
                          <Select onValueChange={(v) => field.onChange(parseInt(v))} value={String(field.value)}>
                            <FormControl>
                              <SelectTrigger data-testid="select-node-tier">
                                <SelectValue placeholder="Select tier" />
                              </SelectTrigger>
                            </FormControl>
                            <SelectContent>
                              <SelectItem value="1">Tier 1 (High-trust: SES dedicated)</SelectItem>
                              <SelectItem value="2">Tier 2 (Transactional: Mailgun/SendGrid)</SelectItem>
                              <SelectItem value="3">Tier 3 (VPS/Testing)</SelectItem>
                            </SelectContent>
                          </Select>
                          <FormDescription>Weight distribution: T1=70%, T2=20%, T3=10%</FormDescription>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-4">
                    <FormField
                      control={form.control}
                      name="host"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Host</FormLabel>
                          <FormControl>
                            <Input placeholder="mail.example.com" {...field} data-testid="input-node-host" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="port"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Port</FormLabel>
                          <FormControl>
                            <Input type="number" placeholder="25" {...field} data-testid="input-node-port" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-4">
                    <FormField
                      control={form.control}
                      name="username"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Username</FormLabel>
                          <FormControl>
                            <Input placeholder="SMTP username" {...field} data-testid="input-node-username" />
                          </FormControl>
                          <FormDescription>For SMTP authentication</FormDescription>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="password"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Password</FormLabel>
                          <FormControl>
                            <Input type="password" placeholder="SMTP password" {...field} data-testid="input-node-password" />
                          </FormControl>
                          <FormDescription>For SMTP authentication</FormDescription>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-4">
                    <FormField
                      control={form.control}
                      name="maxPerHour"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Max per Hour</FormLabel>
                          <FormControl>
                            <Input type="number" {...field} data-testid="input-node-max-hour" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="maxPerDay"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Max per Day</FormLabel>
                          <FormControl>
                            <Input type="number" {...field} data-testid="input-node-max-day" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>
                  <FormField
                    control={form.control}
                    name="apiKey"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>API Key</FormLabel>
                        <FormControl>
                          <Input type="password" placeholder="For API providers" {...field} data-testid="input-node-api-key" />
                        </FormControl>
                        <FormDescription>Required for SES, Mailgun, SendGrid</FormDescription>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name="warmupEnabled"
                    render={({ field }) => (
                      <FormItem className="flex flex-row items-center justify-between rounded-lg border p-3">
                        <div className="space-y-0.5">
                          <FormLabel>Enable Warmup</FormLabel>
                          <FormDescription>
                            Enable warmup schedule for dedicated IPs (VPS). Disable for shared infrastructure (SES, Mailgun).
                          </FormDescription>
                        </div>
                        <FormControl>
                          <Switch
                            checked={field.value}
                            onCheckedChange={field.onChange}
                            data-testid="switch-node-warmup"
                          />
                        </FormControl>
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name="status"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Initial Status</FormLabel>
                        <Select onValueChange={field.onChange} defaultValue={field.value}>
                          <FormControl>
                            <SelectTrigger data-testid="select-node-status">
                              <SelectValue />
                            </SelectTrigger>
                          </FormControl>
                          <SelectContent>
                            <SelectItem value="active">Active</SelectItem>
                            <SelectItem value="paused">Paused</SelectItem>
                            <SelectItem value="warmup">Warmup</SelectItem>
                          </SelectContent>
                        </Select>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <DialogFooter>
                    <Button type="button" variant="outline" onClick={() => setIsOpen(false)}>
                      Cancel
                    </Button>
                    <Button type="submit" disabled={createMutation.isPending} data-testid="button-submit-node">
                      {createMutation.isPending ? "Creating..." : "Create Node"}
                    </Button>
                  </DialogFooter>
                </form>
              </Form>
            </DialogContent>
          </Dialog>
        }
      />

      {ipPoolStats && ipPoolStats.poolSize > 0 && (
        <Card data-testid="card-ip-pool-stats">
          <CardHeader className="pb-2">
            <CardTitle className="text-lg flex items-center gap-2">
              <Network className="h-5 w-5" />
              VPS IP Pool Rotation
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-4 gap-4 mb-4">
              <div className="text-center">
                <div className="text-2xl font-bold">{ipPoolStats.poolSize}</div>
                <div className="text-xs text-muted-foreground">Active IPs</div>
              </div>
              <div className="text-center">
                <div className="text-2xl font-bold text-green-600">{ipPoolStats.totalDailyCapacity.toLocaleString()}</div>
                <div className="text-xs text-muted-foreground">Daily Capacity</div>
              </div>
              <div className="text-center">
                <div className="text-2xl font-bold">{ipPoolStats.usedToday.toLocaleString()}</div>
                <div className="text-xs text-muted-foreground">Sent Today</div>
              </div>
              <div className="text-center">
                <div className="text-2xl font-bold text-blue-600">{ipPoolStats.remainingToday.toLocaleString()}</div>
                <div className="text-xs text-muted-foreground">Remaining</div>
              </div>
            </div>
            <Progress 
              value={(ipPoolStats.usedToday / ipPoolStats.totalDailyCapacity) * 100} 
              className="h-2 mb-4"
            />
            <div className="space-y-2">
              {ipPoolStats.nodeStats.map((node) => (
                <div key={node.nodeId} className="flex items-center justify-between text-sm bg-muted/50 rounded px-3 py-2">
                  <div className="flex items-center gap-2">
                    <div className={`w-2 h-2 rounded-full ${node.healthScore >= 80 ? 'bg-green-500' : node.healthScore >= 50 ? 'bg-yellow-500' : 'bg-red-500'}`} />
                    <span className="font-medium">{node.name}</span>
                    <span className="text-muted-foreground">{node.ip}</span>
                  </div>
                  <div className="flex items-center gap-4">
                    <span className="text-xs">
                      <Flame className="inline h-3 w-3 mr-1 text-orange-500" />
                      Day {node.warmupDay}
                    </span>
                    <span className="text-xs">
                      {node.sentToday.toLocaleString()} / {node.dailyLimit.toLocaleString()}
                    </span>
                    <Progress 
                      value={(node.sentToday / node.dailyLimit) * 100} 
                      className="w-20 h-1.5"
                    />
                  </div>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Node Performance Stats */}
      <Card data-testid="card-node-performance">
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between flex-wrap gap-3">
            <CardTitle className="flex items-center gap-2 text-lg">
              <BarChart3 className="h-5 w-5 text-primary" />
              Node Performance Stats
            </CardTitle>
            
            {/* Enterprise Date Filter */}
            <div className="flex items-center gap-2">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="sm" className="min-w-[140px] justify-between" data-testid="button-date-preset">
                    <CalendarIcon className="h-4 w-4 mr-2" />
                    {presetLabels[datePreset]}
                    <ChevronDown className="h-4 w-4 ml-2 opacity-50" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-48">
                  <DropdownMenuItem onClick={() => setDatePreset("today")} data-testid="button-preset-today">
                    Today
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => setDatePreset("yesterday")} data-testid="button-preset-yesterday">
                    Yesterday
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => setDatePreset("last7days")} data-testid="button-preset-last7days">
                    Last 7 Days
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => setDatePreset("last30days")} data-testid="button-preset-last30days">
                    Last 30 Days
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => setDatePreset("thisWeek")} data-testid="button-preset-thisweek">
                    This Week
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => setDatePreset("thisMonth")} data-testid="button-preset-thismonth">
                    This Month
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => setDatePreset("allTime")} data-testid="button-preset-alltime">
                    All Time
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => { setDatePreset("custom"); setIsDatePickerOpen(true); }} data-testid="button-preset-custom">
                    Custom Range...
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              
              {datePreset === "custom" && (
                <Popover open={isDatePickerOpen} onOpenChange={setIsDatePickerOpen}>
                  <PopoverTrigger asChild>
                    <Button variant="outline" size="sm" className="min-w-[200px] justify-start text-left font-normal" data-testid="button-custom-date-range">
                      <CalendarIcon className="mr-2 h-4 w-4" />
                      {customDateRange.startDate && customDateRange.endDate ? (
                        <>
                          {format(customDateRange.startDate, "MMM d")} - {format(customDateRange.endDate, "MMM d, yyyy")}
                        </>
                      ) : (
                        <span className="text-muted-foreground">Pick dates</span>
                      )}
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-auto p-0" align="end">
                    <div className="p-3 space-y-3">
                      <div className="space-y-1">
                        <label className="text-xs font-medium">Start Date</label>
                        <Calendar
                          mode="single"
                          selected={customDateRange.startDate}
                          onSelect={(date) => setCustomDateRange(prev => ({ ...prev, startDate: date ? startOfDay(date) : undefined }))}
                          initialFocus
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="text-xs font-medium">End Date</label>
                        <Calendar
                          mode="single"
                          selected={customDateRange.endDate}
                          onSelect={(date) => setCustomDateRange(prev => ({ ...prev, endDate: date ? endOfDay(date) : undefined }))}
                        />
                      </div>
                      <Button size="sm" className="w-full" onClick={() => setIsDatePickerOpen(false)} data-testid="button-apply-date-range">
                        Apply Range
                      </Button>
                    </div>
                  </PopoverContent>
                </Popover>
              )}
              
              {datePreset !== "allTime" && (
                <Button variant="ghost" size="sm" onClick={() => setDatePreset("allTime")} data-testid="button-clear-date-filter">
                  Clear
                </Button>
              )}
            </div>
          </div>
        </CardHeader>
        <CardContent>
          {isLoadingPerformance || !performanceStats ? (
            <div className="text-center py-8 text-muted-foreground" data-testid="text-loading-stats">
              Loading performance stats...
            </div>
          ) : performanceStats.length === 0 ? (
            <div className="text-center py-8 text-muted-foreground" data-testid="text-no-stats">
              No performance data available yet. Stats will appear after sending emails.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm" data-testid="table-node-performance">
                <thead>
                  <tr className="border-b">
                    <th className="text-left py-2 px-3 font-medium">Node</th>
                    <th className="text-right py-2 px-3 font-medium">Sent</th>
                    <th className="text-right py-2 px-3 font-medium">
                      <Eye className="inline h-4 w-4 mr-1" />
                      Opens
                    </th>
                    <th className="text-right py-2 px-3 font-medium">
                      <MousePointerClick className="inline h-4 w-4 mr-1" />
                      Clicks
                    </th>
                    <th className="text-right py-2 px-3 font-medium">Bounces</th>
                    <th className="text-right py-2 px-3 font-medium">Open Rate</th>
                    <th className="text-right py-2 px-3 font-medium">Click Rate</th>
                  </tr>
                </thead>
                <tbody>
                  {performanceStats.map((stat) => (
                    <tr key={stat.nodeId} className="border-b hover-elevate" data-testid={`row-node-stats-${stat.nodeId}`}>
                      <td className="py-2 px-3 font-medium" data-testid={`text-node-name-${stat.nodeId}`}>{stat.nodeName}</td>
                      <td className="text-right py-2 px-3" data-testid={`text-sent-${stat.nodeId}`}>{stat.sent.toLocaleString()}</td>
                      <td className="text-right py-2 px-3 text-green-600" data-testid={`text-opens-${stat.nodeId}`}>{stat.opens.toLocaleString()}</td>
                      <td className="text-right py-2 px-3 text-blue-600" data-testid={`text-clicks-${stat.nodeId}`}>{stat.clicks.toLocaleString()}</td>
                      <td className="text-right py-2 px-3 text-red-600" data-testid={`text-bounces-${stat.nodeId}`}>{stat.bounces.toLocaleString()}</td>
                      <td className="text-right py-2 px-3" data-testid={`text-open-rate-${stat.nodeId}`}>
                        <span className={stat.openRate >= 20 ? "text-green-600" : stat.openRate >= 10 ? "text-yellow-600" : "text-red-600"}>
                          {stat.openRate.toFixed(2)}%
                        </span>
                      </td>
                      <td className="text-right py-2 px-3" data-testid={`text-click-rate-${stat.nodeId}`}>
                        <span className={stat.clickRate >= 5 ? "text-green-600" : stat.clickRate >= 2 ? "text-yellow-600" : "text-red-600"}>
                          {stat.clickRate.toFixed(2)}%
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <DataTable
        columns={columns}
        data={nodes || []}
        isLoading={isLoading}
        getRowKey={(node) => node.id}
        emptyMessage="No nodes configured yet. Add your first SMTP or API node."
        emptyIcon={<Server className="h-6 w-6 text-muted-foreground" />}
      />

      <Dialog open={!!editingNode} onOpenChange={(open) => !open && closeDialog()}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Edit Node</DialogTitle>
            <DialogDescription>
              Update node configuration
            </DialogDescription>
          </DialogHeader>
          <Form {...form}>
            <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
              <FormField
                control={form.control}
                name="name"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Name</FormLabel>
                    <FormControl>
                      <Input placeholder="Production VPS 1" {...field} data-testid="input-edit-node-name" />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <div className="grid grid-cols-2 gap-4">
                <FormField
                  control={form.control}
                  name="type"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Type</FormLabel>
                      <Select onValueChange={field.onChange} value={field.value}>
                        <FormControl>
                          <SelectTrigger data-testid="select-edit-node-type">
                            <SelectValue placeholder="Select node type" />
                          </SelectTrigger>
                        </FormControl>
                        <SelectContent>
                          <SelectItem value="smtp">SMTP (Postfix/Postal)</SelectItem>
                          <SelectItem value="http">HTTP Worker</SelectItem>
                          <SelectItem value="ses">AWS SES</SelectItem>
                          <SelectItem value="mailgun">Mailgun</SelectItem>
                          <SelectItem value="sendgrid">SendGrid</SelectItem>
                        </SelectContent>
                      </Select>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="tier"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Tier</FormLabel>
                      <Select onValueChange={(v) => field.onChange(parseInt(v))} value={String(field.value)}>
                        <FormControl>
                          <SelectTrigger data-testid="select-edit-node-tier">
                            <SelectValue placeholder="Select tier" />
                          </SelectTrigger>
                        </FormControl>
                        <SelectContent>
                          <SelectItem value="1">Tier 1 (High-trust)</SelectItem>
                          <SelectItem value="2">Tier 2 (Transactional)</SelectItem>
                          <SelectItem value="3">Tier 3 (VPS/Testing)</SelectItem>
                        </SelectContent>
                      </Select>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <FormField
                  control={form.control}
                  name="host"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Host</FormLabel>
                      <FormControl>
                        <Input placeholder="mail.example.com" {...field} data-testid="input-edit-node-host" />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="port"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Port</FormLabel>
                      <FormControl>
                        <Input type="number" placeholder="25" {...field} data-testid="input-edit-node-port" />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <FormField
                  control={form.control}
                  name="username"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Username</FormLabel>
                      <FormControl>
                        <Input placeholder="SMTP username" {...field} data-testid="input-edit-node-username" />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="password"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Password</FormLabel>
                      <FormControl>
                        <Input type="password" placeholder="Leave blank to keep current" {...field} data-testid="input-edit-node-password" />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <FormField
                  control={form.control}
                  name="maxPerHour"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Max per Hour</FormLabel>
                      <FormControl>
                        <Input type="number" {...field} data-testid="input-edit-node-max-hour" />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="maxPerDay"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Max per Day</FormLabel>
                      <FormControl>
                        <Input type="number" {...field} data-testid="input-edit-node-max-day" />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>
              <FormField
                control={form.control}
                name="apiKey"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>API Key</FormLabel>
                    <FormControl>
                      <Input type="password" placeholder="Leave blank to keep current" {...field} data-testid="input-edit-node-api-key" />
                    </FormControl>
                    <FormDescription>For SES: ACCESS_KEY:SECRET_KEY</FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="warmupEnabled"
                render={({ field }) => (
                  <FormItem className="flex flex-row items-center justify-between rounded-lg border p-3">
                    <div className="space-y-0.5">
                      <FormLabel>Enable Warmup</FormLabel>
                      <FormDescription>
                        Enable for dedicated IPs (VPS). Disable for shared infrastructure.
                      </FormDescription>
                    </div>
                    <FormControl>
                      <Switch
                        checked={field.value}
                        onCheckedChange={field.onChange}
                        data-testid="switch-edit-node-warmup"
                      />
                    </FormControl>
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="status"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Status</FormLabel>
                    <Select onValueChange={field.onChange} value={field.value}>
                      <FormControl>
                        <SelectTrigger data-testid="select-edit-node-status">
                          <SelectValue />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        <SelectItem value="active">Active</SelectItem>
                        <SelectItem value="paused">Paused</SelectItem>
                        <SelectItem value="warmup">Warmup</SelectItem>
                      </SelectContent>
                    </Select>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <DialogFooter>
                <Button type="button" variant="outline" onClick={closeDialog}>
                  Cancel
                </Button>
                <Button type="submit" disabled={updateMutation.isPending} data-testid="button-update-node">
                  {updateMutation.isPending ? "Saving..." : "Save Changes"}
                </Button>
              </DialogFooter>
            </form>
          </Form>
        </DialogContent>
      </Dialog>

      <Dialog open={!!ipManagerNode} onOpenChange={(open) => !open && setIpManagerNode(null)}>
        <DialogContent className="max-w-3xl max-h-[80vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Network className="h-5 w-5" />
              IP Pool - {ipManagerNode?.name}
            </DialogTitle>
            <DialogDescription>
              Manage IP addresses for this node. Each IP can have its own warmup schedule and traffic weight.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm text-muted-foreground">
                {nodePoolIps.length} IP{nodePoolIps.length !== 1 ? "s" : ""} configured
              </div>
              <div className="flex items-center gap-2">
                {/* Only show "Add Node IP" if host is a valid IPv4 address and not already in pool */}
                {ipManagerNode?.host && 
                  /^(?:\d{1,3}\.){3}\d{1,3}$/.test(ipManagerNode.host) &&
                  !nodePoolIps.some(ip => ip.ipAddress === ipManagerNode.host) && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      ipForm.setValue("ipAddress", ipManagerNode.host || "");
                      ipForm.setValue("hostname", "");
                      ipForm.setValue("weight", 10);
                      setIsAddIpOpen(true);
                    }}
                    data-testid="button-add-node-ip"
                  >
                    <Server className="h-4 w-4 mr-2" />
                    Add Node IP
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    if (ipManagerNode?.id) {
                      syncHostingerIpsMutation.mutate();
                    }
                  }}
                  disabled={syncHostingerIpsMutation.isPending || !ipManagerNode?.id}
                  data-testid="button-sync-hostinger"
                >
                  {syncHostingerIpsMutation.isPending ? (
                    <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                  ) : (
                    <Cloud className="h-4 w-4 mr-2" />
                  )}
                  {syncHostingerIpsMutation.isPending ? "Syncing..." : "Sync from Hostinger"}
                </Button>
                <Dialog open={isAddIpOpen} onOpenChange={setIsAddIpOpen}>
                  <DialogTrigger asChild>
                    <Button size="sm" data-testid="button-add-ip">
                      <Plus className="h-4 w-4 mr-2" />
                      Add IP
                    </Button>
                  </DialogTrigger>
                <DialogContent>
                  <DialogHeader>
                    <DialogTitle>Add IP to Pool</DialogTitle>
                    <DialogDescription>
                      Add a new IP address to this node's sending pool.
                    </DialogDescription>
                  </DialogHeader>
                  <Form {...ipForm}>
                    <form onSubmit={ipForm.handleSubmit((data) => createIpMutation.mutate(data))} className="space-y-4">
                      <FormField
                        control={ipForm.control}
                        name="ipAddress"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>IP Address</FormLabel>
                            <FormControl>
                              <Input placeholder="192.168.1.1" {...field} data-testid="input-ip-address" />
                            </FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                      <FormField
                        control={ipForm.control}
                        name="hostname"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>Hostname (for PTR)</FormLabel>
                            <FormControl>
                              <Input placeholder="mail.example.com" {...field} data-testid="input-ip-hostname" />
                            </FormControl>
                            <FormDescription>Should match your PTR record</FormDescription>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                      <FormField
                        control={ipForm.control}
                        name="weight"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>Traffic Weight (%)</FormLabel>
                            <FormControl>
                              <Input type="number" min={0} max={100} {...field} data-testid="input-ip-weight" />
                            </FormControl>
                            <FormDescription>
                              Percentage of traffic for this IP. New IPs should start at 5-10%.
                            </FormDescription>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                      <DialogFooter>
                        <Button type="button" variant="outline" onClick={() => setIsAddIpOpen(false)}>
                          Cancel
                        </Button>
                        <Button type="submit" disabled={createIpMutation.isPending} data-testid="button-submit-ip">
                          {createIpMutation.isPending ? "Adding..." : "Add IP"}
                        </Button>
                      </DialogFooter>
                    </form>
                  </Form>
                </DialogContent>
              </Dialog>
              </div>
            </div>

            {ipsLoading ? (
              <div className="text-center py-8 text-muted-foreground">Loading IPs...</div>
            ) : nodePoolIps.length === 0 ? (
              <Card>
                <CardContent className="py-8 text-center">
                  <Network className="h-8 w-8 mx-auto text-muted-foreground mb-2" />
                  <p className="text-muted-foreground">No IPs configured for this node.</p>
                  <p className="text-xs text-muted-foreground mt-1">
                    Add IPs to enable IP rotation and individual warmup tracking.
                  </p>
                </CardContent>
              </Card>
            ) : (
              <div className="space-y-3">
                {nodePoolIps.map((ip) => (
                  <Card key={ip.id} className="overflow-visible">
                    <CardContent className="p-4">
                      <div className="flex items-center justify-between gap-4">
                        <div className="flex items-center gap-4 flex-1">
                          <div className="flex h-10 w-10 items-center justify-center rounded-md bg-primary/10">
                            <Server className="h-5 w-5 text-primary" />
                          </div>
                          <div>
                            <p className="font-mono font-medium" data-testid={`text-ip-address-${ip.id}`}>
                              {ip.ipAddress}
                            </p>
                            <p className="text-xs text-muted-foreground">
                              {ip.hostname || "No hostname set"}
                            </p>
                          </div>
                        </div>

                        <div className="flex items-center gap-6">
                          <div className="text-center">
                            <div className="text-xs text-muted-foreground">Weight</div>
                            <div className="font-medium">{ip.weight}%</div>
                          </div>

                          <div className="text-center min-w-[80px]">
                            <div className="text-xs text-muted-foreground">Warmup</div>
                            {ip.warmupStatus === "not_started" ? (
                              <span className="text-xs bg-muted px-2 py-0.5 rounded">Not Started</span>
                            ) : ip.warmupStatus === "warming" ? (
                              <div className="flex items-center gap-1">
                                <Flame className="h-3 w-3 text-amber-500" />
                                <span className="text-sm font-medium">Day {ip.warmupDay}/30</span>
                              </div>
                            ) : ip.warmupStatus === "ready" ? (
                              <span className="flex items-center gap-1 text-xs text-green-600">
                                <CheckCircle2 className="h-3 w-3" /> Ready
                              </span>
                            ) : (
                              <span className="flex items-center gap-1 text-xs text-orange-600">
                                <Pause className="h-3 w-3" /> Paused
                              </span>
                            )}
                          </div>

                          <div className="text-center min-w-[80px]">
                            <div className="text-xs text-muted-foreground">Today</div>
                            <div className="font-medium">
                              {ip.sentToday}/{ip.dailyLimit}
                            </div>
                          </div>

                          <div className="text-center min-w-[60px]">
                            <div className="text-xs text-muted-foreground">PTR</div>
                            {ip.ptrStatus === "valid" ? (
                              <CheckCircle2 className="h-4 w-4 text-green-600 mx-auto" />
                            ) : ip.ptrStatus === "invalid" ? (
                              <AlertCircle className="h-4 w-4 text-red-600 mx-auto" />
                            ) : (
                              <span className="text-xs text-muted-foreground">Unknown</span>
                            )}
                          </div>

                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button variant="ghost" size="icon" data-testid={`button-ip-actions-${ip.id}`}>
                                <MoreHorizontal className="h-4 w-4" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              {ip.warmupStatus === "not_started" && (
                                <DropdownMenuItem
                                  onClick={() => startWarmupMutation.mutate(ip.id)}
                                  data-testid={`button-start-warmup-${ip.id}`}
                                >
                                  <Flame className="h-4 w-4 mr-2" />
                                  Start Warmup
                                </DropdownMenuItem>
                              )}
                              {ip.warmupStatus === "warming" && (
                                <DropdownMenuItem
                                  onClick={() => pauseWarmupMutation.mutate(ip.id)}
                                  data-testid={`button-pause-warmup-${ip.id}`}
                                >
                                  <Pause className="h-4 w-4 mr-2" />
                                  Pause Warmup
                                </DropdownMenuItem>
                              )}
                              {ip.warmupStatus === "paused" && (
                                <DropdownMenuItem
                                  onClick={() => resumeWarmupMutation.mutate(ip.id)}
                                  data-testid={`button-resume-warmup-${ip.id}`}
                                >
                                  <Play className="h-4 w-4 mr-2" />
                                  Resume Warmup
                                </DropdownMenuItem>
                              )}
                              <DropdownMenuItem
                                onClick={() => verifyPtrMutation.mutate(ip.id)}
                                disabled={verifyPtrMutation.isPending}
                                data-testid={`button-verify-ptr-${ip.id}`}
                              >
                                <CheckCircle2 className="h-4 w-4 mr-2" />
                                {verifyPtrMutation.isPending ? "Checking..." : "Verify PTR"}
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                onClick={() => deleteIpMutation.mutate(ip.id)}
                                className="text-destructive"
                                data-testid={`button-delete-ip-${ip.id}`}
                              >
                                <Trash2 className="h-4 w-4 mr-2" />
                                Remove IP
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </div>
                      </div>

                      {ip.warmupStatus === "warming" && (
                        <div className="mt-3">
                          <Progress value={(ip.warmupDay / 30) * 100} className="h-1" />
                        </div>
                      )}
                    </CardContent>
                  </Card>
                ))}
              </div>
            )}

            <div className="bg-muted/50 rounded-lg p-4 text-sm">
              <h4 className="font-medium mb-2">IP Warmup Strategy</h4>
              <ul className="space-y-1 text-muted-foreground text-xs">
                <li>• New IPs start at 20 emails/day and scale to 10,000 over 30 days</li>
                <li>• Set new IP weights to 5-10%, gradually increase every 3 days</li>
                <li>• Ensure PTR records match your sending hostname before warmup</li>
                <li>• Domain reputation helps new IPs build trust faster</li>
              </ul>
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setIpManagerNode(null)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Test Email Dialog */}
      <Dialog open={!!testEmailNode} onOpenChange={(open) => !open && setTestEmailNode(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Mail className="h-5 w-5" />
              Send Test Email via {testEmailNode?.name}
            </DialogTitle>
            <DialogDescription>
              Send a test email through this node to verify it's working correctly.
            </DialogDescription>
          </DialogHeader>
          
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <label className="text-sm font-medium">Your Email Address</label>
              <Input
                type="email"
                placeholder="your@email.com"
                value={testEmailAddress}
                onChange={(e) => setTestEmailAddress(e.target.value)}
                data-testid="input-test-email"
              />
              <p className="text-xs text-muted-foreground">
                You'll receive a test email at this address
              </p>
            </div>
            
            <div className="bg-muted/50 rounded-lg p-3 text-sm">
              <h4 className="font-medium mb-1">Node Details</h4>
              <div className="text-xs text-muted-foreground space-y-1">
                <div>Type: <span className="font-mono">{testEmailNode?.type?.toUpperCase()}</span></div>
                <div>Host: <span className="font-mono">{testEmailNode?.host || 'N/A'}</span></div>
                <div>Status: <span className="font-mono">{testEmailNode?.status}</span></div>
              </div>
            </div>
          </div>

          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setTestEmailNode(null)}>
              Cancel
            </Button>
            <Button 
              onClick={() => testEmailNode && sendTestEmailMutation.mutate(testEmailNode.id)}
              disabled={!testEmailAddress || sendTestEmailMutation.isPending}
              data-testid="button-send-test-email"
            >
              {sendTestEmailMutation.isPending ? (
                <>
                  <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                  Sending...
                </>
              ) : (
                <>
                  <Send className="h-4 w-4 mr-2" />
                  Send Test
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
