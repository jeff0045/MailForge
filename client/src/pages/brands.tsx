import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { PageHeader } from "@/components/page-header";
import { DataTable } from "@/components/data-table";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { 
  Plus, 
  Building2, 
  MoreHorizontal, 
  Trash2, 
  Edit,
  Users,
  DollarSign,
  Crown,
  TrendingUp,
  Palette
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { Brand, SendingDomain, Node } from "@shared/schema";

const brandFormSchema = z.object({
  name: z.string().min(1, "Brand name is required"),
  websiteUrl: z.string().url("Valid URL required").optional().or(z.literal("")),
  senderName: z.string().optional(),
  senderEmail: z.string().email("Valid email required").optional().or(z.literal("")),
  replyTo: z.string().email("Valid email required").optional().or(z.literal("")),
  logoUrl: z.string().url("Valid URL required").optional().or(z.literal("")),
  heroImageUrl: z.string().url("Valid URL required").optional().or(z.literal("")),
  primaryColor: z.string().optional(),
  secondaryColor: z.string().optional(),
  ctaColor: z.string().optional(),
  footerLogoUrl: z.string().url("Valid URL required").optional().or(z.literal("")),
  defaultLanguage: z.string().optional(),
  domainId: z.number().optional().nullable(),
  smtpNodeId: z.number().optional().nullable(),
  status: z.enum(["active", "paused"]).default("active"),
});

type BrandFormValues = z.infer<typeof brandFormSchema>;

interface BrandAnalytics {
  brandId: number;
  brandName: string;
  totalUsers: number;
  leads: number;
  depositors: number;
  vips: number;
  bonusHunters: number;
  totalRevenue: string;
  totalBonuses: string;
  totalCashback: string;
  netGamingRevenue: string;
  ngrPerUser: string;
  conversionRate: string;
}

function getStatusBadge(status: string) {
  switch (status) {
    case "active":
      return <Badge variant="default" className="bg-green-500/10 text-green-600 hover:bg-green-500/20">Active</Badge>;
    case "paused":
      return <Badge variant="secondary">Paused</Badge>;
    default:
      return <Badge variant="outline">{status}</Badge>;
  }
}

export default function BrandsPage() {
  const { toast } = useToast();
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [editingBrand, setEditingBrand] = useState<Brand | null>(null);

  const { data: brands, isLoading } = useQuery<Brand[]>({
    queryKey: ["/api/brands"],
  });

  const { data: analytics } = useQuery<BrandAnalytics[]>({
    queryKey: ["/api/brands/analytics"],
  });

  const { data: domains } = useQuery<SendingDomain[]>({
    queryKey: ["/api/domains"],
  });

  const { data: nodes } = useQuery<Node[]>({
    queryKey: ["/api/nodes"],
  });

  const form = useForm<BrandFormValues>({
    resolver: zodResolver(brandFormSchema),
    defaultValues: {
      name: "",
      websiteUrl: "",
      senderName: "",
      senderEmail: "",
      replyTo: "",
      logoUrl: "",
      heroImageUrl: "",
      primaryColor: "#3b82f6",
      secondaryColor: "#7c3aed",
      ctaColor: "#10b981",
      footerLogoUrl: "",
      defaultLanguage: "en",
      status: "active",
    },
  });

  const createMutation = useMutation({
    mutationFn: async (data: BrandFormValues) => {
      const payload = {
        ...data,
        websiteUrl: data.websiteUrl || null,
        senderEmail: data.senderEmail || null,
        replyTo: data.replyTo || null,
        logoUrl: data.logoUrl || null,
        heroImageUrl: data.heroImageUrl || null,
        secondaryColor: data.secondaryColor || null,
        ctaColor: data.ctaColor || null,
        footerLogoUrl: data.footerLogoUrl || null,
        defaultLanguage: data.defaultLanguage || "en",
        domainId: data.domainId || null,
        smtpNodeId: data.smtpNodeId || null,
      };
      return apiRequest("POST", "/api/brands", payload);
    },
    onSuccess: () => {
      toast({ title: "Brand created successfully" });
      queryClient.invalidateQueries({ queryKey: ["/api/brands"] });
      queryClient.invalidateQueries({ queryKey: ["/api/brands/analytics"] });
      setIsDialogOpen(false);
      form.reset();
    },
    onError: (error: Error) => {
      toast({ title: "Failed to create brand", description: error.message, variant: "destructive" });
    },
  });

  const updateMutation = useMutation({
    mutationFn: async ({ id, data }: { id: number; data: BrandFormValues }) => {
      const payload = {
        ...data,
        websiteUrl: data.websiteUrl || null,
        senderEmail: data.senderEmail || null,
        replyTo: data.replyTo || null,
        logoUrl: data.logoUrl || null,
        heroImageUrl: data.heroImageUrl || null,
        secondaryColor: data.secondaryColor || null,
        ctaColor: data.ctaColor || null,
        footerLogoUrl: data.footerLogoUrl || null,
        defaultLanguage: data.defaultLanguage || "en",
        domainId: data.domainId || null,
        smtpNodeId: data.smtpNodeId || null,
      };
      return apiRequest("PATCH", `/api/brands/${id}`, payload);
    },
    onSuccess: () => {
      toast({ title: "Brand updated successfully" });
      queryClient.invalidateQueries({ queryKey: ["/api/brands"] });
      queryClient.invalidateQueries({ queryKey: ["/api/brands/analytics"] });
      setIsDialogOpen(false);
      setEditingBrand(null);
      form.reset();
    },
    onError: (error: Error) => {
      toast({ title: "Failed to update brand", description: error.message, variant: "destructive" });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: number) => {
      return apiRequest("DELETE", `/api/brands/${id}`);
    },
    onSuccess: () => {
      toast({ title: "Brand deleted successfully" });
      queryClient.invalidateQueries({ queryKey: ["/api/brands"] });
      queryClient.invalidateQueries({ queryKey: ["/api/brands/analytics"] });
    },
    onError: (error: Error) => {
      toast({ title: "Failed to delete brand", description: error.message, variant: "destructive" });
    },
  });

  const onSubmit = (data: BrandFormValues) => {
    if (editingBrand) {
      updateMutation.mutate({ id: editingBrand.id, data });
    } else {
      createMutation.mutate(data);
    }
  };

  const openEditDialog = (brand: Brand) => {
    setEditingBrand(brand);
    form.reset({
      name: brand.name,
      websiteUrl: brand.websiteUrl || "",
      senderName: brand.senderName || "",
      senderEmail: brand.senderEmail || "",
      replyTo: brand.replyTo || "",
      logoUrl: brand.logoUrl || "",
      heroImageUrl: brand.heroImageUrl || "",
      primaryColor: brand.primaryColor || "#3b82f6",
      secondaryColor: brand.secondaryColor || "#7c3aed",
      ctaColor: brand.ctaColor || "#10b981",
      footerLogoUrl: brand.footerLogoUrl || "",
      defaultLanguage: brand.defaultLanguage || "en",
      domainId: brand.domainId,
      smtpNodeId: brand.smtpNodeId,
      status: brand.status as "active" | "paused",
    });
    setIsDialogOpen(true);
  };

  const openCreateDialog = () => {
    setEditingBrand(null);
    form.reset({
      name: "",
      websiteUrl: "",
      senderName: "",
      senderEmail: "",
      replyTo: "",
      logoUrl: "",
      heroImageUrl: "",
      primaryColor: "#3b82f6",
      secondaryColor: "#7c3aed",
      ctaColor: "#10b981",
      footerLogoUrl: "",
      defaultLanguage: "en",
      status: "active",
    });
    setIsDialogOpen(true);
  };

  const getAnalyticsForBrand = (brandId: number) => {
    return analytics?.find(a => a.brandId === brandId);
  };

  const columns = [
    {
      key: "name",
      header: "Brand",
      render: (brand: Brand) => {
        return (
          <div className="flex items-center gap-3">
            {brand.primaryColor && (
              <div 
                className="w-8 h-8 rounded-md flex items-center justify-center"
                style={{ backgroundColor: brand.primaryColor }}
              >
                <Building2 className="h-4 w-4 text-white" />
              </div>
            )}
            <div>
              <div className="font-medium">{brand.name}</div>
              {brand.senderEmail && (
                <div className="text-sm text-muted-foreground">{brand.senderEmail}</div>
              )}
            </div>
          </div>
        );
      },
    },
    {
      key: "contacts",
      header: "Contacts",
      render: (brand: Brand) => {
        const brandAnalytics = getAnalyticsForBrand(brand.id);
        if (!brandAnalytics) return <span className="text-muted-foreground">-</span>;
        return (
          <div className="flex items-center gap-2">
            <Users className="h-4 w-4 text-muted-foreground" />
            <span>{brandAnalytics.totalUsers.toLocaleString()}</span>
          </div>
        );
      },
    },
    {
      key: "vips",
      header: "VIPs",
      render: (brand: Brand) => {
        const brandAnalytics = getAnalyticsForBrand(brand.id);
        if (!brandAnalytics) return <span className="text-muted-foreground">-</span>;
        return (
          <div className="flex items-center gap-2">
            <Crown className="h-4 w-4 text-amber-500" />
            <span>{brandAnalytics.vips}</span>
          </div>
        );
      },
    },
    {
      key: "ngr",
      header: "NGR",
      render: (brand: Brand) => {
        const brandAnalytics = getAnalyticsForBrand(brand.id);
        if (!brandAnalytics) return <span className="text-muted-foreground">-</span>;
        const ngr = parseFloat(brandAnalytics.netGamingRevenue);
        return (
          <div className={`flex items-center gap-2 ${ngr < 0 ? 'text-red-600' : 'text-green-600'}`}>
            <DollarSign className="h-4 w-4" />
            <span>${ngr.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
          </div>
        );
      },
    },
    {
      key: "conversion",
      header: "Conversion",
      render: (brand: Brand) => {
        const brandAnalytics = getAnalyticsForBrand(brand.id);
        if (!brandAnalytics) return <span className="text-muted-foreground">-</span>;
        const rate = parseFloat(brandAnalytics.conversionRate);
        return (
          <div className="flex items-center gap-2">
            <TrendingUp className="h-4 w-4 text-muted-foreground" />
            <span>{rate.toFixed(1)}%</span>
          </div>
        );
      },
    },
    {
      key: "status",
      header: "Status",
      render: (brand: Brand) => getStatusBadge(brand.status),
    },
    {
      key: "actions",
      header: "",
      render: (brand: Brand) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" data-testid={`button-brand-actions-${brand.id}`}>
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => openEditDialog(brand)} data-testid={`button-edit-brand-${brand.id}`}>
              <Edit className="h-4 w-4 mr-2" />
              Edit Brand
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem 
              onClick={() => deleteMutation.mutate(brand.id)}
              className="text-destructive"
              data-testid={`button-delete-brand-${brand.id}`}
            >
              <Trash2 className="h-4 w-4 mr-2" />
              Delete Brand
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
  ];

  const totalContacts = analytics?.reduce((sum, a) => sum + a.totalUsers, 0) || 0;
  const totalVIPs = analytics?.reduce((sum, a) => sum + a.vips, 0) || 0;
  const totalNGR = analytics?.reduce((sum, a) => sum + parseFloat(a.netGamingRevenue), 0) || 0;

  return (
    <div className="flex-1 space-y-4 p-4 md:p-6 pt-4">
      <PageHeader
        title="Brands"
        description="Manage your multi-tenant brand configuration"
        actions={
          <Button onClick={openCreateDialog} data-testid="button-add-brand">
            <Plus className="h-4 w-4 mr-2" />
            Add Brand
          </Button>
        }
      />
      <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
          <DialogContent className="sm:max-w-[500px] max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>{editingBrand ? "Edit Brand" : "Add New Brand"}</DialogTitle>
              <DialogDescription>
                {editingBrand ? "Update brand settings" : "Create a new brand for multi-tenant email management"}
              </DialogDescription>
            </DialogHeader>
            <Form {...form}>
              <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
                <FormField
                  control={form.control}
                  name="name"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Brand Name</FormLabel>
                      <FormControl>
                        <Input placeholder="Brasil777.com" {...field} data-testid="input-brand-name" />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <FormField
                  control={form.control}
                  name="websiteUrl"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Website URL</FormLabel>
                      <FormControl>
                        <Input placeholder="https://brasil777.com" {...field} data-testid="input-website-url" />
                      </FormControl>
                      <FormDescription>CTA button link destination</FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <div className="grid grid-cols-2 gap-4">
                  <FormField
                    control={form.control}
                    name="senderName"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Sender Name</FormLabel>
                        <FormControl>
                          <Input placeholder="Brasil777" {...field} data-testid="input-sender-name" />
                        </FormControl>
                        <FormDescription>Default "From" name</FormDescription>
                        <FormMessage />
                      </FormItem>
                    )}
                  />

                  <FormField
                    control={form.control}
                    name="senderEmail"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Sender Email</FormLabel>
                        <FormControl>
                          <Input placeholder="noreply@brasil777.com" {...field} data-testid="input-sender-email" />
                        </FormControl>
                        <FormDescription>Default "From" email</FormDescription>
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
                      <FormLabel>Reply-To Email</FormLabel>
                      <FormControl>
                        <Input placeholder="support@brasil777.com" {...field} data-testid="input-reply-to" />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <div className="grid grid-cols-2 gap-4">
                  <FormField
                    control={form.control}
                    name="primaryColor"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Brand Color</FormLabel>
                        <FormControl>
                          <div className="flex gap-2">
                            <Input type="color" className="w-12 h-9 p-1" {...field} data-testid="input-primary-color" />
                            <Input placeholder="#3b82f6" {...field} className="flex-1" />
                          </div>
                        </FormControl>
                        <FormMessage />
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
                            <SelectTrigger data-testid="select-status">
                              <SelectValue placeholder="Select status" />
                            </SelectTrigger>
                          </FormControl>
                          <SelectContent>
                            <SelectItem value="active">Active</SelectItem>
                            <SelectItem value="paused">Paused</SelectItem>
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
                    name="domainId"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Sending Domain</FormLabel>
                        <Select 
                          onValueChange={(v) => field.onChange(v === "none" ? null : parseInt(v))} 
                          value={field.value?.toString() || "none"}
                        >
                          <FormControl>
                            <SelectTrigger data-testid="select-domain">
                              <SelectValue placeholder="Select domain" />
                            </SelectTrigger>
                          </FormControl>
                          <SelectContent>
                            <SelectItem value="none">None</SelectItem>
                            {domains?.map((d) => (
                              <SelectItem key={d.id} value={d.id.toString()}>{d.domain}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <FormMessage />
                      </FormItem>
                    )}
                  />

                  <FormField
                    control={form.control}
                    name="smtpNodeId"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>SMTP Node</FormLabel>
                        <Select 
                          onValueChange={(v) => field.onChange(v === "auto" ? null : parseInt(v))} 
                          value={field.value?.toString() || "auto"}
                        >
                          <FormControl>
                            <SelectTrigger data-testid="select-smtp-node">
                              <SelectValue placeholder="Select node" />
                            </SelectTrigger>
                          </FormControl>
                          <SelectContent>
                            <SelectItem value="auto">Auto-rotate</SelectItem>
                            {nodes?.map((n) => (
                              <SelectItem key={n.id} value={n.id.toString()}>{n.name}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </div>

                <FormField
                  control={form.control}
                  name="logoUrl"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Logo URL</FormLabel>
                      <FormControl>
                        <Input placeholder="https://example.com/logo.png" {...field} data-testid="input-logo-url" />
                      </FormControl>
                      <FormDescription>Header logo for emails</FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <FormField
                  control={form.control}
                  name="heroImageUrl"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Hero Image URL</FormLabel>
                      <FormControl>
                        <Input placeholder="https://example.com/hero-banner.jpg" {...field} data-testid="input-hero-image-url" />
                      </FormControl>
                      <FormDescription>Banner image for email templates</FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <FormField
                  control={form.control}
                  name="footerLogoUrl"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Footer Logo URL</FormLabel>
                      <FormControl>
                        <Input placeholder="https://example.com/footer-logo.png" {...field} data-testid="input-footer-logo-url" />
                      </FormControl>
                      <FormDescription>Footer logo (can differ from header)</FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <div className="grid grid-cols-3 gap-4">
                  <FormField
                    control={form.control}
                    name="secondaryColor"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Secondary Color</FormLabel>
                        <FormControl>
                          <div className="flex gap-2">
                            <Input type="color" {...field} className="w-12 h-9 p-1 cursor-pointer" data-testid="input-secondary-color" />
                            <Input value={field.value || ""} onChange={field.onChange} placeholder="#7c3aed" className="flex-1" data-testid="input-secondary-color-hex" />
                          </div>
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name="ctaColor"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>CTA Button Color</FormLabel>
                        <FormControl>
                          <div className="flex gap-2">
                            <Input type="color" {...field} className="w-12 h-9 p-1 cursor-pointer" data-testid="input-cta-color" />
                            <Input value={field.value || ""} onChange={field.onChange} placeholder="#10b981" className="flex-1" data-testid="input-cta-color-hex" />
                          </div>
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name="defaultLanguage"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Default Language</FormLabel>
                        <Select onValueChange={field.onChange} value={field.value || "en"}>
                          <FormControl>
                            <SelectTrigger data-testid="select-default-language">
                              <SelectValue placeholder="Select language" />
                            </SelectTrigger>
                          </FormControl>
                          <SelectContent>
                            <SelectItem value="en">English</SelectItem>
                            <SelectItem value="pt_BR">Portuguese (BR)</SelectItem>
                            <SelectItem value="es">Spanish</SelectItem>
                            <SelectItem value="de">German</SelectItem>
                            <SelectItem value="fr">French</SelectItem>
                            <SelectItem value="uk">Ukrainian</SelectItem>
                          </SelectContent>
                        </Select>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </div>

                <DialogFooter>
                  <Button type="submit" disabled={createMutation.isPending || updateMutation.isPending} data-testid="button-save-brand">
                    {createMutation.isPending || updateMutation.isPending ? "Saving..." : editingBrand ? "Update Brand" : "Create Brand"}
                  </Button>
                </DialogFooter>
              </form>
            </Form>
          </DialogContent>
      </Dialog>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2 gap-2">
            <CardTitle className="text-sm font-medium">Total Contacts</CardTitle>
            <Users className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{totalContacts.toLocaleString()}</div>
            <p className="text-xs text-muted-foreground">Across {brands?.length || 0} brands</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2 gap-2">
            <CardTitle className="text-sm font-medium">Total VIPs</CardTitle>
            <Crown className="h-4 w-4 text-amber-500" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{totalVIPs.toLocaleString()}</div>
            <p className="text-xs text-muted-foreground">High-value customers ($288+)</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2 gap-2">
            <CardTitle className="text-sm font-medium">Net Gaming Revenue</CardTitle>
            <DollarSign className="h-4 w-4 text-green-500" />
          </CardHeader>
          <CardContent>
            <div className={`text-2xl font-bold ${totalNGR < 0 ? 'text-red-600' : 'text-green-600'}`}>
              ${totalNGR.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </div>
            <p className="text-xs text-muted-foreground">Deposits - Bonuses - Cashback</p>
          </CardContent>
        </Card>
      </div>

      <DataTable<Brand>
        columns={columns}
        data={brands || []}
        isLoading={isLoading}
        getRowKey={(brand) => brand.id}
      />
    </div>
  );
}
