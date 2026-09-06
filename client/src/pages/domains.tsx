import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { PageHeader } from "@/components/page-header";
import { DataTable } from "@/components/data-table";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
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
import { useToast } from "@/hooks/use-toast";
import { queryClient, apiRequest } from "@/lib/queryClient";
import {
  Plus,
  Globe,
  CheckCircle,
  XCircle,
  Clock,
  MoreHorizontal,
  Trash2,
  Flame,
  Pause,
  Play,
  Cloud,
  Link,
  Unlink,
  RefreshCw,
  Settings,
  Rocket,
  AlertTriangle,
  ShieldCheck,
  Server,
  Users,
  BarChart3,
  Loader2,
} from "lucide-react";
import { SiCloudflare } from "react-icons/si";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Badge } from "@/components/ui/badge";
import type { SendingDomain, InsertSendingDomain, Node } from "@shared/schema";

const domainFormSchema = z.object({
  domain: z.string().min(1, "Domain is required").regex(/^[a-zA-Z0-9][a-zA-Z0-9-_.]+[a-zA-Z0-9]$/, "Invalid domain format"),
  nodeId: z.coerce.number().optional(),
  softDailyLimit: z.coerce.number().min(0).default(0),
  hardDailyLimit: z.coerce.number().min(0).default(0),
  warmupStatus: z.enum(["not_started", "warming", "ready", "paused"]).default("not_started"),
});

const cloudflareFormSchema = z.object({
  zoneId: z.string().min(1, "Zone ID is required"),
  apiToken: z.string().min(1, "API Token is required"),
});

const dnsSetupFormSchema = z.object({
  spfIncludes: z.string().optional(),
  dkimSelector: z.string().default("mail"),
  dkimPublicKey: z.string().optional(),
  dmarcPolicy: z.enum(["none", "quarantine", "reject"]).default("none"),
  dmarcRua: z.string().optional(),
});

type DomainFormValues = z.infer<typeof domainFormSchema>;
type CloudflareFormValues = z.infer<typeof cloudflareFormSchema>;
type DnsSetupFormValues = z.infer<typeof dnsSetupFormSchema>;

interface PrelaunchCheck {
  name: string;
  category: "authentication" | "infrastructure" | "list" | "sending" | "monitoring";
  status: "pass" | "warning" | "fail";
  message: string;
  details?: Record<string, unknown>;
}

interface PrelaunchReport {
  domain: string;
  node?: string;
  timestamp: string;
  overallStatus: "ready" | "warnings" | "not_ready";
  passCount: number;
  warningCount: number;
  failCount: number;
  checks: PrelaunchCheck[];
  recommendations: string[];
}

function DnsStatusIcon({ status }: { status: string }) {
  if (status === "verified") {
    return (
      <Tooltip>
        <TooltipTrigger>
          <CheckCircle className="h-4 w-4 text-emerald-500" />
        </TooltipTrigger>
        <TooltipContent>Verified</TooltipContent>
      </Tooltip>
    );
  }
  if (status === "failed") {
    return (
      <Tooltip>
        <TooltipTrigger>
          <XCircle className="h-4 w-4 text-red-500" />
        </TooltipTrigger>
        <TooltipContent>Failed</TooltipContent>
      </Tooltip>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger>
        <Clock className="h-4 w-4 text-amber-500" />
      </TooltipTrigger>
      <TooltipContent>Pending</TooltipContent>
    </Tooltip>
  );
}

export default function DomainsPage() {
  const [isOpen, setIsOpen] = useState(false);
  const [cfDialogOpen, setCfDialogOpen] = useState(false);
  const [dnsDialogOpen, setDnsDialogOpen] = useState(false);
  const [prelaunchDialogOpen, setPrelaunchDialogOpen] = useState(false);
  const [prelaunchDomainId, setPrelaunchDomainId] = useState<number | null>(null);
  const [selectedDomain, setSelectedDomain] = useState<SendingDomain | null>(null);
  const { toast } = useToast();

  const { data: domains, isLoading } = useQuery<SendingDomain[]>({
    queryKey: ["/api/domains"],
  });

  const { data: nodes } = useQuery<Node[]>({
    queryKey: ["/api/nodes"],
  });

  const { data: prelaunchReport, isLoading: prelaunchLoading, refetch: refetchPrelaunch } = useQuery<PrelaunchReport>({
    queryKey: ["/api/prelaunch", prelaunchDomainId],
    enabled: prelaunchDialogOpen && prelaunchDomainId !== null,
  });

  const runPrelaunchCheck = (domainId: number) => {
    setPrelaunchDomainId(domainId);
    setPrelaunchDialogOpen(true);
    refetchPrelaunch();
  };

  const form = useForm<DomainFormValues>({
    resolver: zodResolver(domainFormSchema),
    defaultValues: {
      domain: "",
      softDailyLimit: 1000,
      hardDailyLimit: 5000,
      warmupStatus: "not_started",
    },
  });

  const cfForm = useForm<CloudflareFormValues>({
    resolver: zodResolver(cloudflareFormSchema),
    defaultValues: {
      zoneId: "",
      apiToken: "",
    },
  });

  const dnsForm = useForm<DnsSetupFormValues>({
    resolver: zodResolver(dnsSetupFormSchema),
    defaultValues: {
      spfIncludes: "",
      dkimSelector: "mail",
      dkimPublicKey: "",
      dmarcPolicy: "none",
      dmarcRua: "",
    },
  });

  const createMutation = useMutation({
    mutationFn: (data: InsertSendingDomain) => apiRequest("POST", "/api/domains", data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/domains"] });
      setIsOpen(false);
      form.reset();
      toast({
        title: "Domain added",
        description: "The domain has been added successfully.",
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

  const updateMutation = useMutation({
    mutationFn: ({ id, ...data }: { id: number; warmupStatus?: string }) =>
      apiRequest("PATCH", `/api/domains/${id}`, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/domains"] });
      toast({
        title: "Domain updated",
        description: "The domain has been updated successfully.",
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiRequest("DELETE", `/api/domains/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/domains"] });
      toast({
        title: "Domain deleted",
        description: "The domain has been deleted.",
      });
    },
  });

  const connectCloudflareMutation = useMutation({
    mutationFn: ({ id, data }: { id: number; data: CloudflareFormValues }) => 
      apiRequest("POST", `/api/domains/${id}/cloudflare/connect`, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/domains"] });
      setCfDialogOpen(false);
      cfForm.reset();
      toast({
        title: "Cloudflare connected",
        description: "DNS management is now enabled for this domain.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Connection failed",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const disconnectCloudflareMutation = useMutation({
    mutationFn: (id: number) => apiRequest("POST", `/api/domains/${id}/cloudflare/disconnect`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/domains"] });
      toast({
        title: "Cloudflare disconnected",
        description: "DNS management has been disabled.",
      });
    },
  });

  const verifyDnsMutation = useMutation({
    mutationFn: (id: number) => apiRequest("GET", `/api/domains/${id}/dns/verify`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/domains"] });
      toast({
        title: "DNS verified",
        description: "DNS records have been checked and status updated.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Verification failed",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const setupDnsMutation = useMutation({
    mutationFn: ({ id, data }: { id: number; data: DnsSetupFormValues }) => {
      const payload = {
        ...data,
        spfIncludes: data.spfIncludes?.split(",").map(s => s.trim()).filter(Boolean) || [],
      };
      return apiRequest("POST", `/api/domains/${id}/dns/setup`, payload);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/domains"] });
      setDnsDialogOpen(false);
      dnsForm.reset();
      toast({
        title: "DNS records configured",
        description: "SPF, DKIM, and DMARC records have been set up.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Setup failed",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const onSubmit = (data: DomainFormValues) => {
    createMutation.mutate(data as InsertSendingDomain);
  };

  const openCloudflareDialog = (domain: SendingDomain) => {
    setSelectedDomain(domain);
    cfForm.reset();
    setCfDialogOpen(true);
  };

  const openDnsDialog = (domain: SendingDomain) => {
    setSelectedDomain(domain);
    dnsForm.reset({
      spfIncludes: domain.spfIncludes || "",
      dkimSelector: domain.dkimSelector || "mail",
      dkimPublicKey: domain.dkimPublicKey || "",
      dmarcPolicy: (domain.dmarcPolicy as "none" | "quarantine" | "reject") || "none",
      dmarcRua: domain.dmarcRua || "",
    });
    setDnsDialogOpen(true);
  };

  const columns = [
    {
      key: "domain",
      header: "Domain",
      render: (domain: SendingDomain) => (
        <div className="flex items-center gap-3">
          <div className="flex h-8 w-8 items-center justify-center rounded-md bg-primary/10 text-primary">
            <Globe className="h-4 w-4" />
          </div>
          <div>
            <p className="font-medium font-mono text-sm">{domain.domain}</p>
            <p className="text-xs text-muted-foreground">
              Node: {nodes?.find((n) => n.id === domain.nodeId)?.name || "Unassigned"}
            </p>
          </div>
        </div>
      ),
    },
    {
      key: "dns",
      header: "DNS",
      render: (domain: SendingDomain) => (
        <div className="flex items-center gap-2">
          <Tooltip>
            <TooltipTrigger className="flex items-center gap-1">
              <span className="text-xs text-muted-foreground">DKIM</span>
              <DnsStatusIcon status={domain.dkimStatus} />
            </TooltipTrigger>
            <TooltipContent>DKIM: {domain.dkimStatus}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger className="flex items-center gap-1">
              <span className="text-xs text-muted-foreground">SPF</span>
              <DnsStatusIcon status={domain.spfStatus} />
            </TooltipTrigger>
            <TooltipContent>SPF: {domain.spfStatus}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger className="flex items-center gap-1">
              <span className="text-xs text-muted-foreground">DMARC</span>
              <DnsStatusIcon status={domain.dmarcStatus} />
            </TooltipTrigger>
            <TooltipContent>DMARC: {domain.dmarcStatus}</TooltipContent>
          </Tooltip>
        </div>
      ),
    },
    {
      key: "warmup",
      header: "Warmup",
      render: (domain: SendingDomain) => (
        <div className="space-y-1 min-w-[120px]">
          <div className="flex items-center justify-between">
            <StatusBadge status={domain.warmupStatus} />
          </div>
          {domain.warmupStatus === "warming" && (
            <div className="space-y-1">
              <Progress value={(domain.warmupDay || 0) * 3.33} className="h-1.5" />
              <span className="text-xs text-muted-foreground">Day {domain.warmupDay || 0}/30</span>
            </div>
          )}
        </div>
      ),
    },
    {
      key: "volume",
      header: "Daily Volume",
      render: (domain: SendingDomain) => {
        const percentage = domain.hardDailyLimit
          ? Math.round(((domain.sentToday || 0) / domain.hardDailyLimit) * 100)
          : 0;
        return (
          <div className="space-y-1 min-w-[100px]">
            <div className="text-sm">
              <span className="font-medium">{(domain.sentToday || 0).toLocaleString()}</span>
              <span className="text-muted-foreground"> / {(domain.hardDailyLimit || 0).toLocaleString()}</span>
            </div>
            <Progress value={percentage} className="h-1.5" />
          </div>
        );
      },
    },
    {
      key: "engagement",
      header: "Score",
      render: (domain: SendingDomain) => (
        <div className="flex items-center gap-2">
          <span
            className={`text-sm font-medium ${
              Number(domain.engagementScore) >= 80
                ? "text-emerald-600 dark:text-emerald-400"
                : Number(domain.engagementScore) >= 50
                ? "text-amber-600 dark:text-amber-400"
                : "text-red-600 dark:text-red-400"
            }`}
          >
            {Number(domain.engagementScore).toFixed(0)}
          </span>
        </div>
      ),
    },
    {
      key: "cloudflare",
      header: "Cloudflare",
      render: (domain: SendingDomain) => (
        domain.cloudflareZoneId ? (
          <Badge variant="outline" className="gap-1 text-orange-500 border-orange-500/30">
            <SiCloudflare className="h-3 w-3" />
            Connected
          </Badge>
        ) : (
          <span className="text-xs text-muted-foreground">Not connected</span>
        )
      ),
    },
    {
      key: "actions",
      header: "",
      className: "w-[50px]",
      render: (domain: SendingDomain) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" data-testid={`button-domain-actions-${domain.id}`}>
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {domain.warmupStatus === "not_started" && (
              <DropdownMenuItem
                onClick={() => updateMutation.mutate({ id: domain.id, warmupStatus: "warming" })}
                data-testid={`button-start-warmup-${domain.id}`}
              >
                <Flame className="h-4 w-4 mr-2" />
                Start Warmup
              </DropdownMenuItem>
            )}
            {domain.warmupStatus === "warming" && (
              <DropdownMenuItem
                onClick={() => updateMutation.mutate({ id: domain.id, warmupStatus: "paused" })}
                data-testid={`button-pause-warmup-${domain.id}`}
              >
                <Pause className="h-4 w-4 mr-2" />
                Pause Warmup
              </DropdownMenuItem>
            )}
            {domain.warmupStatus === "paused" && (
              <DropdownMenuItem
                onClick={() => updateMutation.mutate({ id: domain.id, warmupStatus: "warming" })}
                data-testid={`button-resume-warmup-${domain.id}`}
              >
                <Play className="h-4 w-4 mr-2" />
                Resume Warmup
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            {!domain.cloudflareZoneId ? (
              <DropdownMenuItem
                onClick={() => openCloudflareDialog(domain)}
                data-testid={`button-connect-cloudflare-${domain.id}`}
              >
                <SiCloudflare className="h-4 w-4 mr-2 text-orange-500" />
                Connect Cloudflare
              </DropdownMenuItem>
            ) : (
              <>
                <DropdownMenuItem
                  onClick={() => openDnsDialog(domain)}
                  data-testid={`button-setup-dns-${domain.id}`}
                >
                  <Settings className="h-4 w-4 mr-2" />
                  Setup DNS Records
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => verifyDnsMutation.mutate(domain.id)}
                  data-testid={`button-verify-dns-${domain.id}`}
                >
                  <RefreshCw className="h-4 w-4 mr-2" />
                  Verify DNS
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => disconnectCloudflareMutation.mutate(domain.id)}
                  data-testid={`button-disconnect-cloudflare-${domain.id}`}
                >
                  <Unlink className="h-4 w-4 mr-2" />
                  Disconnect Cloudflare
                </DropdownMenuItem>
              </>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={() => runPrelaunchCheck(domain.id)}
              data-testid={`button-prelaunch-check-${domain.id}`}
            >
              <Rocket className="h-4 w-4 mr-2" />
              Pre-Launch Check
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={() => deleteMutation.mutate(domain.id)}
              className="text-destructive"
              data-testid={`button-delete-domain-${domain.id}`}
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
        title="Sending Domains"
        description="Manage your email sending domains and DNS verification"
        actions={
          <Dialog open={isOpen} onOpenChange={setIsOpen}>
            <DialogTrigger asChild>
              <Button data-testid="button-add-domain">
                <Plus className="h-4 w-4 mr-2" />
                Add Domain
              </Button>
            </DialogTrigger>
            <DialogContent className="max-w-lg">
              <DialogHeader>
                <DialogTitle>Add Sending Domain</DialogTitle>
                <DialogDescription>
                  Configure a new domain for email sending
                </DialogDescription>
              </DialogHeader>
              <Form {...form}>
                <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
                  <FormField
                    control={form.control}
                    name="domain"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Domain</FormLabel>
                        <FormControl>
                          <Input placeholder="mail.example.com" {...field} data-testid="input-domain-name" />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name="nodeId"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Assigned Node</FormLabel>
                        <Select onValueChange={field.onChange} value={field.value?.toString()}>
                          <FormControl>
                            <SelectTrigger data-testid="select-domain-node">
                              <SelectValue placeholder="Select a node" />
                            </SelectTrigger>
                          </FormControl>
                          <SelectContent>
                            {nodes?.map((node) => (
                              <SelectItem key={node.id} value={node.id.toString()}>
                                {node.name} ({node.type})
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <div className="grid grid-cols-2 gap-4">
                    <FormField
                      control={form.control}
                      name="softDailyLimit"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Soft Daily Limit</FormLabel>
                          <FormControl>
                            <Input type="number" {...field} data-testid="input-domain-soft-limit" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="hardDailyLimit"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Hard Daily Limit</FormLabel>
                          <FormControl>
                            <Input type="number" {...field} data-testid="input-domain-hard-limit" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>
                  <FormField
                    control={form.control}
                    name="warmupStatus"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Warmup Status</FormLabel>
                        <Select onValueChange={field.onChange} defaultValue={field.value}>
                          <FormControl>
                            <SelectTrigger data-testid="select-domain-warmup">
                              <SelectValue />
                            </SelectTrigger>
                          </FormControl>
                          <SelectContent>
                            <SelectItem value="not_started">Not Started</SelectItem>
                            <SelectItem value="warming">Start Warming</SelectItem>
                            <SelectItem value="ready">Ready</SelectItem>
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
                    <Button type="submit" disabled={createMutation.isPending} data-testid="button-submit-domain">
                      {createMutation.isPending ? "Adding..." : "Add Domain"}
                    </Button>
                  </DialogFooter>
                </form>
              </Form>
            </DialogContent>
          </Dialog>
        }
      />

      <DataTable
        columns={columns}
        data={domains || []}
        isLoading={isLoading}
        getRowKey={(domain) => domain.id}
        emptyMessage="No domains configured yet. Add your first sending domain."
        emptyIcon={<Globe className="h-6 w-6 text-muted-foreground" />}
      />

      <Dialog open={cfDialogOpen} onOpenChange={setCfDialogOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <SiCloudflare className="h-5 w-5 text-orange-500" />
              Connect Cloudflare
            </DialogTitle>
            <DialogDescription>
              Connect your Cloudflare account to automatically manage DNS records for {selectedDomain?.domain}
            </DialogDescription>
          </DialogHeader>
          <Form {...cfForm}>
            <form onSubmit={cfForm.handleSubmit((data) => selectedDomain && connectCloudflareMutation.mutate({ id: selectedDomain.id, data }))} className="space-y-4">
              <FormField
                control={cfForm.control}
                name="zoneId"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Zone ID</FormLabel>
                    <FormControl>
                      <Input placeholder="Enter your Cloudflare Zone ID" {...field} data-testid="input-cf-zone-id" />
                    </FormControl>
                    <FormDescription>
                      Find this in your Cloudflare dashboard under the domain's Overview page
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={cfForm.control}
                name="apiToken"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>API Token</FormLabel>
                    <FormControl>
                      <Input type="password" placeholder="Enter your Cloudflare API token" {...field} data-testid="input-cf-api-token" />
                    </FormControl>
                    <FormDescription>
                      Create an API token with DNS:Edit permissions for this zone
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setCfDialogOpen(false)}>
                  Cancel
                </Button>
                <Button type="submit" disabled={connectCloudflareMutation.isPending} data-testid="button-submit-cloudflare">
                  {connectCloudflareMutation.isPending ? "Connecting..." : "Connect"}
                </Button>
              </DialogFooter>
            </form>
          </Form>
        </DialogContent>
      </Dialog>

      <Dialog open={dnsDialogOpen} onOpenChange={setDnsDialogOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Setup DNS Records</DialogTitle>
            <DialogDescription>
              Configure SPF, DKIM, and DMARC records for {selectedDomain?.domain}
            </DialogDescription>
          </DialogHeader>
          <Form {...dnsForm}>
            <form onSubmit={dnsForm.handleSubmit((data) => selectedDomain && setupDnsMutation.mutate({ id: selectedDomain.id, data }))} className="space-y-4">
              <FormField
                control={dnsForm.control}
                name="spfIncludes"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>SPF Includes</FormLabel>
                    <FormControl>
                      <Input placeholder="_spf.google.com, amazonses.com" {...field} data-testid="input-spf-includes" />
                    </FormControl>
                    <FormDescription>
                      Comma-separated list of domains to include in SPF record
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <div className="grid grid-cols-2 gap-4">
                <FormField
                  control={dnsForm.control}
                  name="dkimSelector"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>DKIM Selector</FormLabel>
                      <FormControl>
                        <Input placeholder="mail" {...field} data-testid="input-dkim-selector" />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={dnsForm.control}
                  name="dmarcPolicy"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>DMARC Policy</FormLabel>
                      <Select onValueChange={field.onChange} value={field.value}>
                        <FormControl>
                          <SelectTrigger data-testid="select-dmarc-policy">
                            <SelectValue />
                          </SelectTrigger>
                        </FormControl>
                        <SelectContent>
                          <SelectItem value="none">None (Monitor)</SelectItem>
                          <SelectItem value="quarantine">Quarantine</SelectItem>
                          <SelectItem value="reject">Reject</SelectItem>
                        </SelectContent>
                      </Select>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>
              <FormField
                control={dnsForm.control}
                name="dkimPublicKey"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>DKIM Public Key</FormLabel>
                    <FormControl>
                      <Input placeholder="MIGfMA0GCSqGSIb3DQEBAQUAA4..." {...field} data-testid="input-dkim-public-key" />
                    </FormControl>
                    <FormDescription>
                      The public key portion of your DKIM key pair (without headers)
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={dnsForm.control}
                name="dmarcRua"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>DMARC Report Email (optional)</FormLabel>
                    <FormControl>
                      <Input type="email" placeholder="dmarc-reports@example.com" {...field} data-testid="input-dmarc-rua" />
                    </FormControl>
                    <FormDescription>
                      Email address to receive aggregate DMARC reports
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setDnsDialogOpen(false)}>
                  Cancel
                </Button>
                <Button type="submit" disabled={setupDnsMutation.isPending} data-testid="button-submit-dns">
                  {setupDnsMutation.isPending ? "Setting up..." : "Setup DNS Records"}
                </Button>
              </DialogFooter>
            </form>
          </Form>
        </DialogContent>
      </Dialog>

      <Dialog open={prelaunchDialogOpen} onOpenChange={setPrelaunchDialogOpen}>
        <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Rocket className="h-5 w-5" />
              Pre-Launch Checklist
            </DialogTitle>
            <DialogDescription>
              {prelaunchReport?.domain ? `Verification for ${prelaunchReport.domain}` : "Running verification..."}
            </DialogDescription>
          </DialogHeader>

          {prelaunchLoading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
              <span className="ml-3 text-muted-foreground">Running checks...</span>
            </div>
          ) : prelaunchReport ? (
            <div className="space-y-6">
              <div className="flex items-center gap-4 p-4 rounded-lg bg-muted/50">
                <div className={`p-3 rounded-full ${
                  prelaunchReport.overallStatus === "ready" ? "bg-emerald-500/20" :
                  prelaunchReport.overallStatus === "warnings" ? "bg-amber-500/20" : "bg-red-500/20"
                }`}>
                  {prelaunchReport.overallStatus === "ready" ? (
                    <CheckCircle className="h-6 w-6 text-emerald-500" />
                  ) : prelaunchReport.overallStatus === "warnings" ? (
                    <AlertTriangle className="h-6 w-6 text-amber-500" />
                  ) : (
                    <XCircle className="h-6 w-6 text-red-500" />
                  )}
                </div>
                <div className="flex-1">
                  <h3 className="font-semibold">
                    {prelaunchReport.overallStatus === "ready" ? "Ready for Launch" :
                     prelaunchReport.overallStatus === "warnings" ? "Ready with Warnings" : "Not Ready"}
                  </h3>
                  <p className="text-sm text-muted-foreground">
                    {prelaunchReport.passCount} passed, {prelaunchReport.warningCount} warnings, {prelaunchReport.failCount} failed
                  </p>
                </div>
                {prelaunchReport.node && (
                  <Badge variant="outline" className="flex items-center gap-1">
                    <Server className="h-3 w-3" />
                    {prelaunchReport.node}
                  </Badge>
                )}
              </div>

              {["authentication", "infrastructure", "list", "sending", "monitoring"].map((category) => {
                const categoryChecks = prelaunchReport.checks.filter(c => c.category === category);
                if (categoryChecks.length === 0) return null;
                
                const categoryIcon = {
                  authentication: <ShieldCheck className="h-4 w-4" />,
                  infrastructure: <Server className="h-4 w-4" />,
                  list: <Users className="h-4 w-4" />,
                  sending: <Flame className="h-4 w-4" />,
                  monitoring: <BarChart3 className="h-4 w-4" />,
                }[category];

                const categoryLabel = {
                  authentication: "Technical Authentication",
                  infrastructure: "Infrastructure",
                  list: "List & Hygiene",
                  sending: "Sending Strategy",
                  monitoring: "Monitoring",
                }[category];

                return (
                  <div key={category} className="space-y-2">
                    <h4 className="flex items-center gap-2 font-medium text-sm text-muted-foreground">
                      {categoryIcon}
                      {categoryLabel}
                    </h4>
                    <div className="space-y-1">
                      {categoryChecks.map((check, i) => (
                        <div key={i} className="flex items-start gap-3 p-2 rounded-md hover-elevate">
                          {check.status === "pass" ? (
                            <CheckCircle className="h-4 w-4 text-emerald-500 mt-0.5 shrink-0" />
                          ) : check.status === "warning" ? (
                            <AlertTriangle className="h-4 w-4 text-amber-500 mt-0.5 shrink-0" />
                          ) : (
                            <XCircle className="h-4 w-4 text-red-500 mt-0.5 shrink-0" />
                          )}
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-medium">{check.name}</p>
                            <p className="text-xs text-muted-foreground">{check.message}</p>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}

              {prelaunchReport.recommendations.length > 0 && (
                <div className="space-y-2 p-4 rounded-lg bg-amber-500/10 border border-amber-500/20">
                  <h4 className="flex items-center gap-2 font-medium text-amber-600 dark:text-amber-400">
                    <AlertTriangle className="h-4 w-4" />
                    Recommendations
                  </h4>
                  <ul className="space-y-1">
                    {prelaunchReport.recommendations.map((rec, i) => (
                      <li key={i} className="text-sm text-muted-foreground flex items-start gap-2">
                        <span className="text-amber-600 dark:text-amber-400">•</span>
                        {rec}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ) : null}

          <DialogFooter>
            <Button variant="outline" onClick={() => setPrelaunchDialogOpen(false)}>
              Close
            </Button>
            <Button onClick={() => refetchPrelaunch()} disabled={prelaunchLoading} data-testid="button-rerun-prelaunch">
              {prelaunchLoading ? (
                <>
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  Running...
                </>
              ) : (
                <>
                  <RefreshCw className="h-4 w-4 mr-2" />
                  Re-run Check
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
