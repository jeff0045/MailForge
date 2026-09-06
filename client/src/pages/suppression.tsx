import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { PageHeader } from "@/components/page-header";
import { DataTable } from "@/components/data-table";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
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
import { Plus, ListX, MoreHorizontal, Trash2, Search, AlertTriangle, XCircle, Ban, Globe, Mail, Download, Upload } from "lucide-react";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { Suppression, InsertSuppression, DomainSuppression, InsertDomainSuppression } from "@shared/schema";

const suppressionFormSchema = z.object({
  email: z.string().email("Valid email required"),
  reason: z.enum(["bounce", "complaint", "manual", "unsubscribed"]),
  source: z.string().optional(),
});

const domainFormSchema = z.object({
  domain: z.string().min(3, "Valid domain required").regex(/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/, "Invalid domain format"),
  reason: z.string().min(1, "Reason required"),
});

type SuppressionFormValues = z.infer<typeof suppressionFormSchema>;
type DomainFormValues = z.infer<typeof domainFormSchema>;

function EmailSuppressionTab() {
  const [isOpen, setIsOpen] = useState(false);
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [searchEmail, setSearchEmail] = useState("");
  const { toast } = useToast();

  const { data: suppressions, isLoading } = useQuery<Suppression[]>({
    queryKey: ["/api/suppression"],
  });

  const importMutation = useMutation({
    mutationFn: async (emails: string[]) => {
      const response = await apiRequest("POST", "/api/suppression/import", { emails, reason: "manual", source: "csv-import" });
      return await response.json();
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/suppression"] });
      setIsImportOpen(false);
      setImportText("");
      toast({
        title: "Import complete",
        description: `Imported ${data.imported} emails, skipped ${data.skipped} duplicates.`,
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Import failed",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const handleExport = () => {
    window.open("/api/suppression/export", "_blank");
  };

  const handleImport = () => {
    const lines = importText.split(/[\n,;]/).map(e => e.trim()).filter(e => e && e.includes("@"));
    if (lines.length === 0) {
      toast({
        title: "No valid emails",
        description: "Please enter email addresses separated by newlines or commas.",
        variant: "destructive",
      });
      return;
    }
    importMutation.mutate(lines);
  };

  const form = useForm<SuppressionFormValues>({
    resolver: zodResolver(suppressionFormSchema),
    defaultValues: {
      email: "",
      reason: "manual",
      source: "",
    },
  });

  const createMutation = useMutation({
    mutationFn: (data: InsertSuppression) => apiRequest("POST", "/api/suppression", data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/suppression"] });
      setIsOpen(false);
      form.reset();
      toast({
        title: "Email suppressed",
        description: "The email has been added to the suppression list.",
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

  const deleteMutation = useMutation({
    mutationFn: (email: string) => apiRequest("DELETE", `/api/suppression/${encodeURIComponent(email)}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/suppression"] });
      toast({
        title: "Email removed",
        description: "The email has been removed from the suppression list.",
      });
    },
  });

  const onSubmit = (data: SuppressionFormValues) => {
    createMutation.mutate(data as InsertSuppression);
  };

  const stats = suppressions
    ? {
        total: suppressions.length,
        bounces: suppressions.filter((s) => s.reason === "bounce").length,
        complaints: suppressions.filter((s) => s.reason === "complaint").length,
        unsubscribes: suppressions.filter((s) => s.reason === "unsubscribed").length,
      }
    : { total: 0, bounces: 0, complaints: 0, unsubscribes: 0 };

  const filteredSuppressions = searchEmail
    ? suppressions?.filter((s) =>
        s.email.toLowerCase().includes(searchEmail.toLowerCase())
      )
    : suppressions;

  const columns = [
    {
      key: "email",
      header: "Email",
      render: (item: Suppression) => (
        <span className="text-sm font-mono">{item.email}</span>
      ),
    },
    {
      key: "reason",
      header: "Reason",
      render: (item: Suppression) => <StatusBadge status={item.reason} />,
    },
    {
      key: "source",
      header: "Source",
      render: (item: Suppression) => (
        <span className="text-sm text-muted-foreground">
          {item.source || "System"}
        </span>
      ),
    },
    {
      key: "createdAt",
      header: "Added",
      render: (item: Suppression) => (
        <span className="text-sm text-muted-foreground">
          {new Date(item.createdAt).toLocaleDateString()}
        </span>
      ),
    },
    {
      key: "actions",
      header: "",
      className: "w-[50px]",
      render: (item: Suppression) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" data-testid={`button-suppression-actions-${item.email}`}>
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              onClick={() => deleteMutation.mutate(item.email)}
              className="text-destructive"
              data-testid={`button-remove-suppression-${item.email}`}
            >
              <Trash2 className="h-4 w-4 mr-2" />
              Delist (Remove)
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
  ];

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-4">
        <div className="text-sm text-muted-foreground">
          Manage individual email addresses that should not receive campaigns. 
          Soft bounces automatically escalate to suppression after 5 consecutive failures.
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" onClick={handleExport} data-testid="button-export-suppression">
            <Download className="h-4 w-4 mr-2" />
            Export CSV
          </Button>
          <Dialog open={isImportOpen} onOpenChange={setIsImportOpen}>
            <DialogTrigger asChild>
              <Button variant="outline" data-testid="button-import-suppression">
                <Upload className="h-4 w-4 mr-2" />
                Import
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Import Suppression List</DialogTitle>
                <DialogDescription>
                  Paste email addresses below, one per line or separated by commas
                </DialogDescription>
              </DialogHeader>
              <Textarea
                placeholder="email1@example.com&#10;email2@example.com&#10;email3@example.com"
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                rows={10}
                data-testid="textarea-import-emails"
              />
              <DialogFooter>
                <Button variant="outline" onClick={() => setIsImportOpen(false)} data-testid="button-cancel-import">
                  Cancel
                </Button>
                <Button onClick={handleImport} disabled={importMutation.isPending} data-testid="button-submit-import">
                  {importMutation.isPending ? "Importing..." : "Import Emails"}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
          <Dialog open={isOpen} onOpenChange={setIsOpen}>
            <DialogTrigger asChild>
              <Button data-testid="button-add-suppression">
                <Plus className="h-4 w-4 mr-2" />
                Add Email
              </Button>
            </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Add to Suppression List</DialogTitle>
              <DialogDescription>
                Manually add an email to the suppression list
              </DialogDescription>
            </DialogHeader>
            <Form {...form}>
              <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
                <FormField
                  control={form.control}
                  name="email"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Email Address</FormLabel>
                      <FormControl>
                        <Input
                          placeholder="user@example.com"
                          {...field}
                          data-testid="input-suppression-email"
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="reason"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Reason</FormLabel>
                      <Select onValueChange={field.onChange} defaultValue={field.value}>
                        <FormControl>
                          <SelectTrigger data-testid="select-suppression-reason">
                            <SelectValue />
                          </SelectTrigger>
                        </FormControl>
                        <SelectContent>
                          <SelectItem value="manual">Manual</SelectItem>
                          <SelectItem value="bounce">Bounce</SelectItem>
                          <SelectItem value="complaint">Complaint</SelectItem>
                          <SelectItem value="unsubscribed">Unsubscribed</SelectItem>
                        </SelectContent>
                      </Select>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="source"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Source (Optional)</FormLabel>
                      <FormControl>
                        <Input
                          placeholder="Manual addition by admin"
                          {...field}
                          data-testid="input-suppression-source"
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <DialogFooter>
                  <Button type="button" variant="outline" onClick={() => setIsOpen(false)}>
                    Cancel
                  </Button>
                  <Button type="submit" disabled={createMutation.isPending} data-testid="button-submit-suppression">
                    {createMutation.isPending ? "Adding..." : "Add to Suppression"}
                  </Button>
                </DialogFooter>
              </form>
            </Form>
          </DialogContent>
        </Dialog>
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-4">
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-md bg-muted">
                <Ban className="h-5 w-5 text-muted-foreground" />
              </div>
              <div>
                <div className="text-2xl font-bold" data-testid="text-total-suppressed">{stats.total}</div>
                <p className="text-xs text-muted-foreground">Total Suppressed</p>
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
                <div className="text-2xl font-bold" data-testid="text-bounces">{stats.bounces}</div>
                <p className="text-xs text-muted-foreground">Bounces</p>
              </div>
            </div>
          </CardContent>
        </Card>
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-md bg-amber-500/10">
                <AlertTriangle className="h-5 w-5 text-amber-500" />
              </div>
              <div>
                <div className="text-2xl font-bold" data-testid="text-complaints">{stats.complaints}</div>
                <p className="text-xs text-muted-foreground">Complaints</p>
              </div>
            </div>
          </CardContent>
        </Card>
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-md bg-blue-500/10">
                <ListX className="h-5 w-5 text-blue-500" />
              </div>
              <div>
                <div className="text-2xl font-bold" data-testid="text-unsubscribes">{stats.unsubscribes}</div>
                <p className="text-xs text-muted-foreground">Unsubscribes</p>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      <div className="flex items-center gap-4">
        <div className="relative flex-1 max-w-sm">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            placeholder="Search by email..."
            value={searchEmail}
            onChange={(e) => setSearchEmail(e.target.value)}
            className="pl-10"
            data-testid="input-search-suppression"
          />
        </div>
      </div>

      <DataTable
        columns={columns}
        data={filteredSuppressions || []}
        isLoading={isLoading}
        getRowKey={(item) => item.email}
        emptyMessage="No suppressed emails. Your suppression list is empty."
        emptyIcon={<ListX className="h-6 w-6 text-muted-foreground" />}
      />
    </div>
  );
}

function DomainSuppressionTab() {
  const [isOpen, setIsOpen] = useState(false);
  const [searchDomain, setSearchDomain] = useState("");
  const { toast } = useToast();

  const { data: domains, isLoading } = useQuery<DomainSuppression[]>({
    queryKey: ["/api/domain-suppression"],
  });

  const form = useForm<DomainFormValues>({
    resolver: zodResolver(domainFormSchema),
    defaultValues: {
      domain: "",
      reason: "",
    },
  });

  const createMutation = useMutation({
    mutationFn: (data: InsertDomainSuppression) => apiRequest("POST", "/api/domain-suppression", data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/domain-suppression"] });
      setIsOpen(false);
      form.reset();
      toast({
        title: "Domain blocked",
        description: "All emails to this domain will be blocked.",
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

  const deleteMutation = useMutation({
    mutationFn: (domain: string) => apiRequest("DELETE", `/api/domain-suppression/${encodeURIComponent(domain)}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/domain-suppression"] });
      toast({
        title: "Domain unblocked",
        description: "Emails to this domain can now be sent.",
      });
    },
  });

  const onSubmit = (data: DomainFormValues) => {
    createMutation.mutate({ ...data, source: "manual" } as InsertDomainSuppression);
  };

  const filteredDomains = searchDomain
    ? domains?.filter((d) =>
        d.domain.toLowerCase().includes(searchDomain.toLowerCase())
      )
    : domains;

  const columns = [
    {
      key: "domain",
      header: "Domain",
      render: (item: DomainSuppression) => (
        <div className="flex items-center gap-2">
          <Globe className="h-4 w-4 text-muted-foreground" />
          <span className="text-sm font-mono">{item.domain}</span>
        </div>
      ),
    },
    {
      key: "reason",
      header: "Reason",
      render: (item: DomainSuppression) => (
        <span className="text-sm">{item.reason}</span>
      ),
    },
    {
      key: "source",
      header: "Source",
      render: (item: DomainSuppression) => (
        <StatusBadge status={item.source || "manual"} />
      ),
    },
    {
      key: "stats",
      header: "Stats",
      render: (item: DomainSuppression) => (
        <div className="text-sm text-muted-foreground">
          {item.bounceRate ? `${(Number(item.bounceRate) * 100).toFixed(1)}% bounce` : ""}
          {item.emailCount ? ` (${item.emailCount} emails)` : ""}
        </div>
      ),
    },
    {
      key: "createdAt",
      header: "Blocked",
      render: (item: DomainSuppression) => (
        <span className="text-sm text-muted-foreground">
          {new Date(item.createdAt).toLocaleDateString()}
        </span>
      ),
    },
    {
      key: "actions",
      header: "",
      className: "w-[50px]",
      render: (item: DomainSuppression) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" data-testid={`button-domain-actions-${item.domain}`}>
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              onClick={() => deleteMutation.mutate(item.domain)}
              className="text-destructive"
              data-testid={`button-unblock-domain-${item.domain}`}
            >
              <Trash2 className="h-4 w-4 mr-2" />
              Unblock Domain
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
  ];

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div className="text-sm text-muted-foreground">
          Block entire domains to prevent sending to any email address at that domain.
          Useful for blocking spam traps, competitor domains, or domains with high bounce rates.
        </div>
        <Dialog open={isOpen} onOpenChange={setIsOpen}>
          <DialogTrigger asChild>
            <Button data-testid="button-add-domain-suppression">
              <Plus className="h-4 w-4 mr-2" />
              Block Domain
            </Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Block Domain</DialogTitle>
              <DialogDescription>
                All emails to this domain will be blocked from sending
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
                        <Input
                          placeholder="example.com"
                          {...field}
                          data-testid="input-domain-suppression"
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="reason"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Reason</FormLabel>
                      <FormControl>
                        <Input
                          placeholder="e.g., High bounce rate, spam trap domain"
                          {...field}
                          data-testid="input-domain-reason"
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <DialogFooter>
                  <Button type="button" variant="outline" onClick={() => setIsOpen(false)}>
                    Cancel
                  </Button>
                  <Button type="submit" disabled={createMutation.isPending} data-testid="button-submit-domain">
                    {createMutation.isPending ? "Blocking..." : "Block Domain"}
                  </Button>
                </DialogFooter>
              </form>
            </Form>
          </DialogContent>
        </Dialog>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-md bg-red-500/10">
                <Globe className="h-5 w-5 text-red-500" />
              </div>
              <div>
                <div className="text-2xl font-bold" data-testid="text-blocked-domains">{domains?.length || 0}</div>
                <p className="text-xs text-muted-foreground">Blocked Domains</p>
              </div>
            </div>
          </CardContent>
        </Card>
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-md bg-amber-500/10">
                <AlertTriangle className="h-5 w-5 text-amber-500" />
              </div>
              <div>
                <div className="text-2xl font-bold" data-testid="text-auto-blocked">
                  {domains?.filter((d) => d.source === "auto").length || 0}
                </div>
                <p className="text-xs text-muted-foreground">Auto-Blocked</p>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      <div className="flex items-center gap-4">
        <div className="relative flex-1 max-w-sm">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            placeholder="Search by domain..."
            value={searchDomain}
            onChange={(e) => setSearchDomain(e.target.value)}
            className="pl-10"
            data-testid="input-search-domain"
          />
        </div>
      </div>

      <DataTable
        columns={columns}
        data={filteredDomains || []}
        isLoading={isLoading}
        getRowKey={(item) => item.domain}
        emptyMessage="No blocked domains. Domain-level blocking is not active."
        emptyIcon={<Globe className="h-6 w-6 text-muted-foreground" />}
      />
    </div>
  );
}

export default function SuppressionPage() {
  return (
    <div className="space-y-6 p-6">
      <PageHeader
        title="Suppression List"
        description="Manage emails and domains that should not receive any campaigns"
      />

      <Tabs defaultValue="emails" className="space-y-6">
        <TabsList>
          <TabsTrigger value="emails" data-testid="tab-email-suppression">
            <Mail className="h-4 w-4 mr-2" />
            Email Addresses
          </TabsTrigger>
          <TabsTrigger value="domains" data-testid="tab-domain-suppression">
            <Globe className="h-4 w-4 mr-2" />
            Domains
          </TabsTrigger>
        </TabsList>

        <TabsContent value="emails">
          <EmailSuppressionTab />
        </TabsContent>

        <TabsContent value="domains">
          <DomainSuppressionTab />
        </TabsContent>
      </Tabs>
    </div>
  );
}
