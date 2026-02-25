import { useState, useRef, useCallback, useEffect, useMemo } from "react";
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
} from "@/components/ui/form";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { 
  Plus, 
  Users, 
  MoreHorizontal, 
  Trash2, 
  Upload,
  UserPlus,
  Mail,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  AlertCircle,
  Download,
  Loader2,
  Send,
  TrendingUp,
  DollarSign,
  Crown
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { Contact, InsertContact, List, Node, SendingDomain, Segment, Brand, ContactImport } from "@shared/schema";
import { ImportContactsDialog } from "@/components/import-contacts-dialog";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { ChevronDown, History, FileText } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

const contactFormSchema = z.object({
  email: z.string().email("Valid email required"),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  country: z.string().optional(),
  language: z.string().optional(),
});

type ContactFormValues = z.infer<typeof contactFormSchema>;

function getStatusBadge(status: string) {
  switch (status) {
    case "active":
      return <Badge variant="default" className="bg-green-500/10 text-green-600 hover:bg-green-500/20">Active</Badge>;
    case "unsubscribed":
      return <Badge variant="secondary">Unsubscribed</Badge>;
    case "bounced":
      return <Badge variant="destructive">Bounced</Badge>;
    case "complained":
      return <Badge variant="destructive">Complained</Badge>;
    default:
      return <Badge variant="outline">{status}</Badge>;
  }
}

function getFinancialSegmentBadge(segment: string, totalDeposited?: string | null) {
  const amount = totalDeposited ? parseFloat(totalDeposited) : 0;
  switch (segment) {
    case "VIP":
      return (
        <Badge variant="default" className="bg-amber-500/10 text-amber-600 hover:bg-amber-500/20">
          <Crown className="h-3 w-3 mr-1" />
          VIP (${amount.toFixed(0)})
        </Badge>
      );
    case "Depositor":
      return (
        <Badge variant="default" className="bg-blue-500/10 text-blue-600 hover:bg-blue-500/20">
          <DollarSign className="h-3 w-3 mr-1" />
          Depositor (${amount.toFixed(0)})
        </Badge>
      );
    default:
      return (
        <Badge variant="outline" className="text-muted-foreground">
          Lead
        </Badge>
      );
  }
}

export default function ContactsPage() {
  const [isAddOpen, setIsAddOpen] = useState(false);
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [isAddToListOpen, setIsAddToListOpen] = useState(false);
  const [isTestEmailOpen, setIsTestEmailOpen] = useState(false);
  const [selectedContact, setSelectedContact] = useState<Contact | null>(null);
  const [importData, setImportData] = useState<string>("");
  const [page, setPage] = useState(0);
  const [pageSize] = useState(50);
  const [searchQuery, setSearchQuery] = useState("");
  const [filterBrandId, setFilterBrandId] = useState<string>("");
  const [importResults, setImportResults] = useState<{
    success: number;
    imported: number;
    updated: number;
    blocked: number;
    failed: number;
    errors: string[];
    batchId?: string;
    brandId?: number;
  } | null>(null);
  const [selectedListId, setSelectedListId] = useState<string>("");
  const [newListName, setNewListName] = useState<string>("");
  const [isCreatingNewList, setIsCreatingNewList] = useState(false);
  const [selectedSegmentId, setSelectedSegmentId] = useState<string>("");
  const [newSegmentName, setNewSegmentName] = useState<string>("");
  const [isCreatingNewSegment, setIsCreatingNewSegment] = useState(false);
  const [csvHeaders, setCsvHeaders] = useState<string[]>([]);
  const [fieldMapping, setFieldMapping] = useState<Record<string, string>>({});
  const [importStep, setImportStep] = useState<"upload" | "mapping">("upload");
  const [selectedBrandId, setSelectedBrandId] = useState<string>(""); // Brand-aware import
  const [importFilename, setImportFilename] = useState<string>(""); // Source tracking
  const [importType, setImportType] = useState<"contacts" | "deposits">("contacts"); // File type selector
  const [depositResults, setDepositResults] = useState<{
    totalDeposits: number;
    processedUsers: number;
    matched: number;
    unmatched: number;
    skipped: number;
    errors: string[];
  } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { toast } = useToast();
  
  const contactFields = useMemo(() => [
    { key: "email", label: "Email", required: true },
    { key: "firstName", label: "First Name" },
    { key: "lastName", label: "Last Name" },
    { key: "country", label: "Country" },
    { key: "language", label: "Language" },
  ], []);

  const { data: contactsResponse, isLoading } = useQuery<{ contacts: Contact[]; total: number }>({
    queryKey: ["/api/contacts", page, pageSize, filterBrandId, searchQuery],
    queryFn: async () => {
      const params = new URLSearchParams();
      params.set("limit", pageSize.toString());
      params.set("offset", (page * pageSize).toString());
      if (filterBrandId) params.set("brandId", filterBrandId);
      if (searchQuery) params.set("search", searchQuery);
      const res = await fetch(`/api/contacts?${params.toString()}`);
      if (!res.ok) throw new Error("Failed to fetch contacts");
      return res.json();
    },
  });
  
  const contacts = contactsResponse?.contacts || [];
  const totalContacts = contactsResponse?.total || 0;
  const totalPages = Math.ceil(totalContacts / pageSize);

  const { data: lists } = useQuery<List[]>({
    queryKey: ["/api/lists"],
    enabled: isImportOpen,
    staleTime: 60000,
  });

  const { data: segments } = useQuery<Segment[]>({
    queryKey: ["/api/segments"],
    enabled: isImportOpen,
    staleTime: 60000,
  });

  const { data: nodes } = useQuery<Node[]>({
    queryKey: ["/api/nodes"],
    enabled: isImportOpen || isTestEmailOpen,
    staleTime: 60000,
  });

  const { data: domains } = useQuery<SendingDomain[]>({
    queryKey: ["/api/domains"],
    enabled: isImportOpen || isTestEmailOpen,
    staleTime: 60000,
  });

  const { data: brands } = useQuery<Brand[]>({
    queryKey: ["/api/brands"],
    staleTime: 60000,
  });

  const [isHistoryOpen, setIsHistoryOpen] = useState(false);

  const { data: importHistory } = useQuery<ContactImport[]>({
    queryKey: ["/api/contacts/imports"],
    enabled: isHistoryOpen,
    staleTime: 30000,
  });

  const form = useForm<ContactFormValues>({
    resolver: zodResolver(contactFormSchema),
    defaultValues: {
      email: "",
      firstName: "",
      lastName: "",
      country: "",
      language: "",
    },
  });

  const createMutation = useMutation({
    mutationFn: (data: InsertContact) => apiRequest("POST", "/api/contacts", data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/contacts"] });
      setIsAddOpen(false);
      form.reset();
      toast({
        title: "Contact created",
        description: "The contact has been added successfully.",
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
    mutationFn: (id: number) => apiRequest("DELETE", `/api/contacts/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/contacts"] });
      toast({
        title: "Contact deleted",
        description: "The contact has been removed.",
      });
    },
  });

  const importMutation = useMutation({
    mutationFn: async ({ contacts, brandId, filename, listId, newListName, segmentId, newSegmentName }: { 
      contacts: InsertContact[]; 
      brandId?: number;
      filename?: string;
      listId?: number; 
      newListName?: string;
      segmentId?: number;
      newSegmentName?: string;
    }) => {
      const response = await apiRequest("POST", "/api/contacts/import", { contacts, brandId, filename, listId, newListName, segmentId, newSegmentName });
      return response.json();
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/contacts"] });
      queryClient.invalidateQueries({ queryKey: ["/api/lists"] });
      queryClient.invalidateQueries({ queryKey: ["/api/segments"] });
      setImportResults(data);
      const brandName = brands?.find(b => b.id === data.brandId)?.name;
      const destinations = [
        brandName ? `brand "${brandName}"` : null,
        data.listName ? `list "${data.listName}"` : null,
        data.segmentName ? `segment "${data.segmentName}"` : null
      ].filter(Boolean).join(", ");
      toast({
        title: "Import complete",
        description: `${data.imported || 0} imported, ${data.updated || 0} updated, ${data.blocked || 0} blocked${destinations ? ` (${destinations})` : ""}.`,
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

  const depositImportMutation = useMutation({
    mutationFn: async ({ deposits, filename }: { deposits: Record<string, unknown>[]; filename: string }) => {
      const response = await apiRequest("POST", "/api/contacts/import-deposits", { deposits, filename });
      return response.json();
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/contacts"] });
      setDepositResults(data);
      toast({
        title: "Deposit import complete",
        description: `${data.matched} contacts updated, ${data.unmatched} unmatched, ${data.skipped} non-completed deposits skipped.`,
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Deposit import failed",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const addToListMutation = useMutation({
    mutationFn: async ({ contactId, listId }: { contactId: number; listId: number }) => {
      return apiRequest("POST", `/api/lists/${listId}/contacts`, { contactId });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/lists"] });
      setIsAddToListOpen(false);
      setSelectedContact(null);
      toast({
        title: "Contact added to list",
        description: "The contact has been added to the selected list.",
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

  const sendTestEmailMutation = useMutation({
    mutationFn: async ({ to, nodeId, domainId }: { to: string; nodeId: number; domainId: number }) => {
      const response = await apiRequest("POST", "/api/send/test", { to, nodeId, domainId });
      return response.json();
    },
    onSuccess: (data) => {
      setIsTestEmailOpen(false);
      setSelectedContact(null);
      if (data.success) {
        toast({
          title: "Test email sent",
          description: `Email successfully sent to ${selectedContact?.email}`,
        });
      } else {
        toast({
          title: "Send failed",
          description: data.error || "Could not send email",
          variant: "destructive",
        });
      }
    },
    onError: (error: Error) => {
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const onSubmit = (data: ContactFormValues) => {
    createMutation.mutate(data as InsertContact);
  };

  const handleFileUpload = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    setImportFilename(file.name); // Track source file for batch management
    const reader = new FileReader();
    reader.onload = (e) => {
      const content = e.target?.result as string;
      setImportData(content);
      detectAndMapHeaders(content);
    };
    reader.readAsText(file);
  };

  const detectAndMapHeaders = (csvContent: string) => {
    const lines = csvContent.trim().split("\n");
    if (lines.length < 1) return;
    
    const headers = lines[0].split(",").map(h => h.trim().replace(/^"|"$/g, ""));
    setCsvHeaders(headers);
    
    // Auto-detect field mappings
    const autoMapping: Record<string, string> = {};
    headers.forEach((header, index) => {
      const headerLower = header.toLowerCase();
      if (headerLower === "email" || headerLower === "e-mail") {
        autoMapping.email = header;
      } else if (headerLower === "first_name" || headerLower === "firstname" || headerLower === "name") {
        autoMapping.firstName = header;
      } else if (headerLower === "last_name" || headerLower === "lastname") {
        autoMapping.lastName = header;
      } else if (headerLower === "country") {
        autoMapping.country = header;
      } else if (headerLower === "language" || headerLower === "lang") {
        autoMapping.language = header;
      }
    });
    setFieldMapping(autoMapping);
    setImportStep("mapping");
  };

  const parseAndImportCSV = () => {
    const lines = importData.trim().split("\n");
    if (lines.length < 2) {
      toast({
        title: "Invalid CSV",
        description: "CSV must have a header row and at least one data row.",
        variant: "destructive",
      });
      return;
    }

    const headers = lines[0].split(",").map(h => h.trim().replace(/^"|"$/g, ""));
    
    // Find indices based on field mapping
    const getIndex = (field: string) => {
      const mappedHeader = fieldMapping[field];
      return mappedHeader ? headers.findIndex(h => h === mappedHeader) : -1;
    };
    
    const emailIndex = getIndex("email");
    
    if (emailIndex === -1) {
      toast({
        title: "Email field required",
        description: "Please map the Email field to a column.",
        variant: "destructive",
      });
      return;
    }

    const firstNameIndex = getIndex("firstName");
    const lastNameIndex = getIndex("lastName");
    const countryIndex = getIndex("country");
    const languageIndex = getIndex("language");

    const contacts: InsertContact[] = [];
    
    for (let i = 1; i < lines.length; i++) {
      const values = lines[i].split(",").map(v => v.trim().replace(/^"|"$/g, ""));
      const email = values[emailIndex]?.toLowerCase?.();
      
      if (email && email.includes("@")) {
        contacts.push({
          email,
          firstName: firstNameIndex >= 0 ? values[firstNameIndex] || undefined : undefined,
          lastName: lastNameIndex >= 0 ? values[lastNameIndex] || undefined : undefined,
          country: countryIndex >= 0 ? values[countryIndex] || undefined : undefined,
          language: languageIndex >= 0 ? values[languageIndex] || undefined : undefined,
        });
      }
    }

    if (contacts.length === 0) {
      toast({
        title: "No valid contacts",
        description: "No valid email addresses found in the CSV.",
        variant: "destructive",
      });
      return;
    }

    const listId = selectedListId && selectedListId !== "new" && selectedListId !== "none" ? parseInt(selectedListId, 10) : undefined;
    const listName = isCreatingNewList && newListName.trim() ? newListName.trim() : undefined;
    const segId = selectedSegmentId && selectedSegmentId !== "new" && selectedSegmentId !== "none" ? parseInt(selectedSegmentId, 10) : undefined;
    const segName = isCreatingNewSegment && newSegmentName.trim() ? newSegmentName.trim() : undefined;
    const brandIdNum = selectedBrandId && selectedBrandId !== "none" ? parseInt(selectedBrandId, 10) : undefined;
    
    importMutation.mutate({ 
      contacts, 
      brandId: brandIdNum, 
      filename: importFilename || undefined,
      listId, 
      newListName: listName, 
      segmentId: segId, 
      newSegmentName: segName 
    });
  };

  const downloadTemplate = () => {
    const template = "email,first_name,last_name,country,language\njohn@example.com,John,Doe,US,en\njane@example.com,Jane,Smith,UK,en";
    const blob = new Blob([template], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "contacts_template.csv";
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleSendTest = useCallback((contact: Contact) => {
    setSelectedContact(contact);
    setIsTestEmailOpen(true);
  }, []);

  const handleAddToList = useCallback((contact: Contact) => {
    setSelectedContact(contact);
    setIsAddToListOpen(true);
  }, []);

  const handleDelete = useCallback((id: number) => {
    deleteMutation.mutate(id);
  }, [deleteMutation]);

  const columns = useMemo(() => [
    {
      key: "email",
      header: "Contact",
      render: (contact: Contact) => (
        <div className="flex items-center gap-3">
          <div className="flex h-8 w-8 items-center justify-center rounded-full bg-primary/10 text-primary">
            <Mail className="h-4 w-4" />
          </div>
          <div>
            <p className="font-medium">{contact.email}</p>
            {(contact.firstName || contact.lastName) && (
              <p className="text-xs text-muted-foreground">
                {[contact.firstName, contact.lastName].filter(Boolean).join(" ")}
              </p>
            )}
          </div>
        </div>
      ),
    },
    {
      key: "status",
      header: "Status",
      render: (contact: Contact) => getStatusBadge(contact.status),
    },
    {
      key: "financialSegment",
      header: "Segment",
      render: (contact: Contact) => getFinancialSegmentBadge(contact.financialSegment, contact.totalDeposited),
    },
    {
      key: "leadScore",
      header: "Score",
      render: (contact: Contact) => (
        <div className="flex items-center gap-1">
          <span className={`font-medium ${(contact.leadScore || 0) >= 50 ? 'text-green-600' : (contact.leadScore || 0) >= 20 ? 'text-yellow-600' : 'text-muted-foreground'}`}>
            {contact.leadScore || 0}
          </span>
          {(contact.leadScore || 0) >= 50 && <TrendingUp className="h-3 w-3 text-green-600" />}
        </div>
      ),
    },
    {
      key: "country",
      header: "Location",
      render: (contact: Contact) => (
        <span className="text-sm text-muted-foreground">
          {[contact.country, contact.language].filter(Boolean).join(" / ") || "-"}
        </span>
      ),
    },
    {
      key: "createdAt",
      header: "Added",
      render: (contact: Contact) => (
        <span className="text-sm text-muted-foreground">
          {new Date(contact.createdAt).toLocaleDateString()}
        </span>
      ),
    },
    {
      key: "actions",
      header: "",
      className: "w-[50px]",
      render: (contact: Contact) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" data-testid={`button-contact-actions-${contact.id}`}>
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              onClick={() => handleSendTest(contact)}
              data-testid={`button-send-test-${contact.id}`}
            >
              <Send className="h-4 w-4 mr-2" />
              Send Test Email
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => handleAddToList(contact)}
              data-testid={`button-add-to-list-${contact.id}`}
            >
              <UserPlus className="h-4 w-4 mr-2" />
              Add to List
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={() => handleDelete(contact.id)}
              className="text-destructive"
              data-testid={`button-delete-contact-${contact.id}`}
            >
              <Trash2 className="h-4 w-4 mr-2" />
              Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
  ], [handleSendTest, handleAddToList, handleDelete]);

  return (
    <div className="space-y-6 p-6">
      <PageHeader
        title="Contacts"
        description="Manage your email contacts and import new subscribers"
        actions={
          <div className="flex gap-2">
            <ImportContactsDialog
              trigger={
                <Button 
                  variant="outline" 
                  data-testid="button-import-contacts"
                  onMouseEnter={() => {
                    queryClient.prefetchQuery({ queryKey: ["/api/lists"] });
                    queryClient.prefetchQuery({ queryKey: ["/api/segments"] });
                    queryClient.prefetchQuery({ queryKey: ["/api/brands"] });
                  }}
                >
                  <Upload className="h-4 w-4 mr-2" />
                  Import CSV
                </Button>
              }
              brands={brands}
              lists={lists}
              segments={segments}
            />

            <Dialog open={isAddOpen} onOpenChange={setIsAddOpen}>
              <DialogTrigger asChild>
                <Button data-testid="button-add-contact">
                  <Plus className="h-4 w-4 mr-2" />
                  Add Contact
                </Button>
              </DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Add Contact</DialogTitle>
                  <DialogDescription>
                    Add a new contact to your database
                  </DialogDescription>
                </DialogHeader>
                <Form {...form}>
                  <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
                    <FormField
                      control={form.control}
                      name="email"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Email *</FormLabel>
                          <FormControl>
                            <Input placeholder="john@example.com" {...field} data-testid="input-contact-email" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <div className="grid grid-cols-2 gap-4">
                      <FormField
                        control={form.control}
                        name="firstName"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>First Name</FormLabel>
                            <FormControl>
                              <Input placeholder="John" {...field} data-testid="input-contact-first-name" />
                            </FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                      <FormField
                        control={form.control}
                        name="lastName"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>Last Name</FormLabel>
                            <FormControl>
                              <Input placeholder="Doe" {...field} data-testid="input-contact-last-name" />
                            </FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-4">
                      <FormField
                        control={form.control}
                        name="country"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>Country</FormLabel>
                            <FormControl>
                              <Input placeholder="US" {...field} data-testid="input-contact-country" />
                            </FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                      <FormField
                        control={form.control}
                        name="language"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>Language</FormLabel>
                            <FormControl>
                              <Input placeholder="en" {...field} data-testid="input-contact-language" />
                            </FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    </div>
                    <DialogFooter>
                      <Button type="button" variant="outline" onClick={() => setIsAddOpen(false)}>
                        Cancel
                      </Button>
                      <Button type="submit" disabled={createMutation.isPending} data-testid="button-submit-contact">
                        {createMutation.isPending ? "Adding..." : "Add Contact"}
                      </Button>
                    </DialogFooter>
                  </form>
                </Form>
              </DialogContent>
            </Dialog>
          </div>
        }
      />

      <Dialog open={isAddToListOpen} onOpenChange={setIsAddToListOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add to List</DialogTitle>
            <DialogDescription>
              Select a list to add {selectedContact?.email} to
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            {lists?.map((list) => (
              <Button
                key={list.id}
                variant="outline"
                className="w-full justify-start"
                onClick={() => {
                  if (selectedContact) {
                    addToListMutation.mutate({ contactId: selectedContact.id, listId: list.id });
                  }
                }}
                disabled={addToListMutation.isPending}
                data-testid={`button-select-list-${list.id}`}
              >
                <Users className="h-4 w-4 mr-2" />
                {list.name}
                <span className="ml-auto text-muted-foreground text-xs">
                  {list.contactCount || 0} contacts
                </span>
              </Button>
            ))}
            {(!lists || lists.length === 0) && (
              <p className="text-sm text-muted-foreground text-center py-4">
                No lists available. Create a list first.
              </p>
            )}
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={isTestEmailOpen} onOpenChange={(open) => {
        setIsTestEmailOpen(open);
        if (!open) setSelectedContact(null);
      }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Send Test Email</DialogTitle>
            <DialogDescription>
              Send a test email to {selectedContact?.email}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              Select a node and domain to send the test email:
            </p>
            {nodes && nodes.length > 0 && domains && domains.length > 0 ? (
              <div className="space-y-2 max-h-64 overflow-y-auto">
                {(() => {
                  const verifiedDomains = domains.filter(d => d.spfStatus === "verified" && d.dkimStatus === "verified");
                  const activeNodes = nodes.filter(n => n.status === "active");
                  
                  if (verifiedDomains.length === 0) {
                    return (
                      <p className="text-sm text-muted-foreground text-center py-4">
                        No verified domains available. Verify SPF and DKIM first.
                      </p>
                    );
                  }
                  
                  if (activeNodes.length === 0) {
                    return (
                      <p className="text-sm text-muted-foreground text-center py-4">
                        No active nodes available.
                      </p>
                    );
                  }
                  
                  return activeNodes.map((node) => 
                    verifiedDomains.map((domain) => (
                      <Button
                        key={`${node.id}-${domain.id}`}
                        variant="outline"
                        className="w-full justify-start"
                        onClick={() => {
                          if (selectedContact) {
                            sendTestEmailMutation.mutate({
                              to: selectedContact.email,
                              nodeId: node.id,
                              domainId: domain.id,
                            });
                          }
                        }}
                        disabled={sendTestEmailMutation.isPending}
                        data-testid={`button-send-via-${node.id}-${domain.id}`}
                      >
                        <Send className="h-4 w-4 mr-2" />
                        <span className="truncate">{domain.domain}</span>
                        <span className="ml-auto text-muted-foreground text-xs truncate max-w-[120px]">
                          via {node.name}
                        </span>
                      </Button>
                    ))
                  );
                })()}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground text-center py-4">
                No nodes or domains configured. Set up a sending node and domain first.
              </p>
            )}
            {sendTestEmailMutation.isPending && (
              <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                Sending...
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>

      <DataTable
        columns={columns}
        data={contacts || []}
        isLoading={isLoading}
        getRowKey={(contact) => contact.id}
        emptyMessage="No contacts yet. Import a CSV or add contacts manually."
        emptyIcon={<Users className="h-6 w-6 text-muted-foreground" />}
      />
      
      {/* Pagination Controls */}
      {totalContacts > 0 && (
        <div className="flex items-center justify-between mt-4 px-2">
          <div className="text-sm text-muted-foreground">
            Showing {page * pageSize + 1} - {Math.min((page + 1) * pageSize, totalContacts)} of {totalContacts.toLocaleString()} contacts
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPage(0)}
              disabled={page === 0}
              data-testid="button-first-page"
            >
              First
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPage(p => Math.max(0, p - 1))}
              disabled={page === 0}
              data-testid="button-prev-page"
            >
              Previous
            </Button>
            <span className="text-sm px-2">
              Page {page + 1} of {totalPages}
            </span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPage(p => Math.min(totalPages - 1, p + 1))}
              disabled={page >= totalPages - 1}
              data-testid="button-next-page"
            >
              Next
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPage(totalPages - 1)}
              disabled={page >= totalPages - 1}
              data-testid="button-last-page"
            >
              Last
            </Button>
          </div>
        </div>
      )}

      {/* Import History Section */}
      {importHistory && importHistory.length > 0 && (
        <div className="mt-6">
          <Collapsible open={isHistoryOpen} onOpenChange={setIsHistoryOpen}>
            <CollapsibleTrigger asChild>
              <Button variant="ghost" className="w-full justify-between p-4 hover-elevate" data-testid="button-toggle-import-history">
                <div className="flex items-center gap-2">
                  <History className="h-4 w-4" />
                  <span>Import History ({importHistory.length} batches)</span>
                </div>
                <ChevronDown className={`h-4 w-4 transition-transform ${isHistoryOpen ? "rotate-180" : ""}`} />
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent>
              <Card className="mt-2">
                <CardContent className="p-4">
                  <div className="space-y-3">
                    {importHistory.slice(0, 10).map((batch) => (
                      <div 
                        key={batch.id} 
                        className="flex items-center justify-between p-3 rounded-lg bg-muted/50 hover-elevate"
                        data-testid={`import-batch-${batch.id}`}
                      >
                        <div className="flex items-center gap-3">
                          <FileText className="h-4 w-4 text-muted-foreground" />
                          <div>
                            <p className="font-medium text-sm">{batch.filename}</p>
                            <p className="text-xs text-muted-foreground">
                              {new Date(batch.createdAt).toLocaleDateString()} {new Date(batch.createdAt).toLocaleTimeString()}
                              {batch.brandId && brands?.find(b => b.id === batch.brandId) && 
                                ` • ${brands.find(b => b.id === batch.brandId)?.name}`}
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-4">
                          <div className="text-right text-xs">
                            <div className="flex items-center gap-2">
                              <span className="text-green-600">{batch.imported} new</span>
                              <span className="text-blue-600">{batch.updated} updated</span>
                              {batch.blocked > 0 && <span className="text-amber-600">{batch.blocked} blocked</span>}
                              {batch.failed > 0 && <span className="text-red-600">{batch.failed} failed</span>}
                            </div>
                          </div>
                          <Badge variant={batch.status === "completed" ? "default" : batch.status === "failed" ? "destructive" : "secondary"}>
                            {batch.status}
                          </Badge>
                        </div>
                      </div>
                    ))}
                  </div>
                </CardContent>
              </Card>
            </CollapsibleContent>
          </Collapsible>
        </div>
      )}
    </div>
  );
}
