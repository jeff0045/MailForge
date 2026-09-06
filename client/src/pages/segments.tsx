import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { PageHeader } from "@/components/page-header";
import { DataTable } from "@/components/data-table";
import { Button } from "@/components/ui/button";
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
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { Plus, Filter, MoreHorizontal, Trash2, Users, Eye, Pencil, UserPlus, Download } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import type { Contact } from "@shared/schema";
import type { Segment as BaseSegment, InsertSegment } from "@shared/schema";

type Segment = BaseSegment & { recentContactsAdded7d?: number };

const segmentFormSchema = z.object({
  name: z.string().min(1, "Segment name is required"),
  description: z.string().optional(),
  definitionJson: z.string().optional(),
});

type SegmentFormValues = z.infer<typeof segmentFormSchema>;

export default function SegmentsPage() {
  const [isOpen, setIsOpen] = useState(false);
  const [isEditOpen, setIsEditOpen] = useState(false);
  const [isViewOpen, setIsViewOpen] = useState(false);
  const [selectedSegment, setSelectedSegment] = useState<Segment | null>(null);
  const { toast } = useToast();

  const { data: segments, isLoading } = useQuery<Segment[]>({
    queryKey: ["/api/segments"],
  });

  const form = useForm<SegmentFormValues>({
    resolver: zodResolver(segmentFormSchema),
    defaultValues: {
      name: "",
      description: "",
      definitionJson: "",
    },
  });

  const createMutation = useMutation({
    mutationFn: (data: InsertSegment) => apiRequest("POST", "/api/segments", data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/segments"] });
      setIsOpen(false);
      form.reset();
      toast({
        title: "Segment created",
        description: "The segment has been created successfully.",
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
    mutationFn: (id: number) => apiRequest("DELETE", `/api/segments/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/segments"] });
      toast({
        title: "Segment deleted",
        description: "The segment has been deleted.",
      });
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, data }: { id: number; data: Partial<InsertSegment> }) =>
      apiRequest("PATCH", `/api/segments/${id}`, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/segments"] });
      setIsEditOpen(false);
      setSelectedSegment(null);
      editForm.reset();
      toast({
        title: "Segment updated",
        description: "The segment has been updated successfully.",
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

  const { data: segmentContacts } = useQuery<Contact[]>({
    queryKey: ["/api/segments", selectedSegment?.id, "contacts"],
    queryFn: async () => {
      if (!selectedSegment) return [];
      const res = await fetch(`/api/segments/${selectedSegment.id}/contacts`);
      if (!res.ok) return [];
      return res.json();
    },
    enabled: !!selectedSegment && isViewOpen,
  });

  const editForm = useForm<SegmentFormValues>({
    resolver: zodResolver(segmentFormSchema),
    defaultValues: {
      name: "",
      description: "",
      definitionJson: "",
    },
  });

  const handleExport = (segment: Segment) => {
    const link = document.createElement("a");
    link.href = `/api/segments/${segment.id}/export`;
    link.download = `segment_${segment.name}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    toast({
      title: "Export started",
      description: `Downloading contacts from "${segment.name}"`,
    });
  };

  const openEditDialog = (segment: Segment) => {
    setSelectedSegment(segment);
    editForm.reset({
      name: segment.name,
      description: segment.description || "",
      definitionJson: segment.definitionJson ? JSON.stringify(segment.definitionJson, null, 2) : "",
    });
    setIsEditOpen(true);
  };

  const onEditSubmit = (data: SegmentFormValues) => {
    if (!selectedSegment) return;
    const submitData: Partial<InsertSegment> = {
      name: data.name,
      description: data.description,
      definitionJson: data.definitionJson ? JSON.parse(data.definitionJson) : {},
    };
    updateMutation.mutate({ id: selectedSegment.id, data: submitData });
  };

  const onSubmit = (data: SegmentFormValues) => {
    const submitData: InsertSegment = {
      name: data.name,
      description: data.description,
      definitionJson: data.definitionJson ? JSON.parse(data.definitionJson) : {},
    };
    createMutation.mutate(submitData);
  };

  const columns = [
    {
      key: "name",
      header: "Segment Name",
      render: (segment: Segment) => (
        <div className="flex items-center gap-3">
          <div className="flex h-8 w-8 items-center justify-center rounded-md bg-primary/10 text-primary">
            <Filter className="h-4 w-4" />
          </div>
          <div>
            <p className="font-medium">{segment.name}</p>
            <p className="text-xs text-muted-foreground truncate max-w-[300px]">
              {segment.description || "No description"}
            </p>
          </div>
        </div>
      ),
    },
    {
      key: "estimatedCount",
      header: "Est. Contacts",
      render: (segment: Segment) => (
        <div className="flex items-center gap-2">
          <Users className="h-4 w-4 text-muted-foreground" />
          <span className="font-medium">{(segment.estimatedCount || 0).toLocaleString()}</span>
        </div>
      ),
    },
    {
      key: "recentContactsAdded7d",
      header: "Updated (7d)",
      render: (segment: Segment) => {
        const count = segment.recentContactsAdded7d || 0;
        return (
          <div className="flex items-center gap-2">
            <UserPlus className="h-4 w-4 text-muted-foreground" />
            <span className={`font-medium ${count > 0 ? "text-green-600 dark:text-green-400" : "text-muted-foreground"}`} data-testid={`text-recent-contacts-${segment.id}`}>
              {count.toLocaleString()}
            </span>
          </div>
        );
      },
    },
    {
      key: "rules",
      header: "Rules",
      render: (segment: Segment) => {
        const ruleCount = segment.definitionJson
          ? Object.keys(segment.definitionJson).length
          : 0;
        return (
          <span className="text-sm text-muted-foreground">
            {ruleCount} rule{ruleCount !== 1 ? "s" : ""}
          </span>
        );
      },
    },
    {
      key: "createdAt",
      header: "Created",
      render: (segment: Segment) => (
        <span className="text-sm text-muted-foreground">
          {new Date(segment.createdAt).toLocaleDateString()}
        </span>
      ),
    },
    {
      key: "actions",
      header: "",
      className: "w-[50px]",
      render: (segment: Segment) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" data-testid={`button-segment-actions-${segment.id}`}>
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              onClick={() => {
                setSelectedSegment(segment);
                setIsViewOpen(true);
              }}
              data-testid={`button-view-segment-${segment.id}`}
            >
              <Eye className="h-4 w-4 mr-2" />
              View Contacts
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => openEditDialog(segment)}
              data-testid={`button-edit-segment-${segment.id}`}
            >
              <Pencil className="h-4 w-4 mr-2" />
              Edit
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => handleExport(segment)}
              data-testid={`button-export-segment-${segment.id}`}
            >
              <Download className="h-4 w-4 mr-2" />
              Export CSV
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={() => deleteMutation.mutate(segment.id)}
              className="text-destructive"
              data-testid={`button-delete-segment-${segment.id}`}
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
        title="Segments"
        description="Create dynamic segments based on contact attributes"
        actions={
          <Dialog open={isOpen} onOpenChange={setIsOpen}>
            <DialogTrigger asChild>
              <Button data-testid="button-create-segment">
                <Plus className="h-4 w-4 mr-2" />
                Create Segment
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Create Segment</DialogTitle>
                <DialogDescription>
                  Define rules to dynamically group contacts
                </DialogDescription>
              </DialogHeader>
              <Form {...form}>
                <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
                  <FormField
                    control={form.control}
                    name="name"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Segment Name</FormLabel>
                        <FormControl>
                          <Input placeholder="Active Users" {...field} data-testid="input-segment-name" />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name="description"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Description (Optional)</FormLabel>
                        <FormControl>
                          <Textarea
                            placeholder="Users who have opened an email in the last 30 days"
                            {...field}
                            data-testid="textarea-segment-description"
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name="definitionJson"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Rules (JSON)</FormLabel>
                        <FormControl>
                          <Textarea
                            placeholder='{"status": "active", "country": "US"}'
                            className="font-mono text-sm"
                            {...field}
                            data-testid="textarea-segment-rules"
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
                    <Button type="submit" disabled={createMutation.isPending} data-testid="button-submit-segment">
                      {createMutation.isPending ? "Creating..." : "Create Segment"}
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
        data={segments || []}
        isLoading={isLoading}
        getRowKey={(segment) => segment.id}
        emptyMessage="No segments yet. Create your first segment."
        emptyIcon={<Filter className="h-6 w-6 text-muted-foreground" />}
      />

      {/* View Segment Contacts Dialog */}
      <Dialog open={isViewOpen} onOpenChange={(open) => {
        setIsViewOpen(open);
        if (!open) setSelectedSegment(null);
      }}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Filter className="h-5 w-5" />
              {selectedSegment?.name}
            </DialogTitle>
            <DialogDescription>
              {selectedSegment?.description || "Contacts in this segment"}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="flex items-center gap-4">
              <Badge variant="secondary">
                <Users className="h-3 w-3 mr-1" />
                {selectedSegment?.estimatedCount || 0} contacts
              </Badge>
              {selectedSegment?.definitionJson && Object.keys(selectedSegment.definitionJson).length > 0 && (
                <Badge variant="outline">
                  {Object.keys(selectedSegment.definitionJson).length} rules
                </Badge>
              )}
            </div>
            
            {selectedSegment?.definitionJson && Object.keys(selectedSegment.definitionJson).length > 0 && (
              <Card>
                <CardHeader className="pb-2">
                  <CardTitle className="text-sm">Segment Rules</CardTitle>
                </CardHeader>
                <CardContent>
                  <pre className="text-xs bg-muted p-2 rounded overflow-x-auto">
                    {JSON.stringify(selectedSegment.definitionJson, null, 2)}
                  </pre>
                </CardContent>
              </Card>
            )}

            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm">Contacts</CardTitle>
              </CardHeader>
              <CardContent>
                <ScrollArea className="h-[200px]">
                  {segmentContacts && segmentContacts.length > 0 ? (
                    <div className="space-y-2">
                      {segmentContacts.map((contact) => (
                        <div key={contact.id} className="flex items-center justify-between p-2 rounded bg-muted/50">
                          <div>
                            <p className="text-sm font-medium">{contact.email}</p>
                            <p className="text-xs text-muted-foreground">
                              {contact.firstName} {contact.lastName}
                            </p>
                          </div>
                          <Badge variant={contact.status === "active" ? "default" : "secondary"}>
                            {contact.status}
                          </Badge>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-sm text-muted-foreground text-center py-4">
                      No contacts in this segment yet.
                    </p>
                  )}
                </ScrollArea>
              </CardContent>
            </Card>
          </div>
          <DialogFooter className="flex-wrap gap-2">
            <Button variant="outline" onClick={() => setIsViewOpen(false)}>
              Close
            </Button>
            {selectedSegment && (
              <Button onClick={() => handleExport(selectedSegment)} data-testid="button-export-segment-dialog">
                <Download className="h-4 w-4 mr-2" />
                Export CSV
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Edit Segment Dialog */}
      <Dialog open={isEditOpen} onOpenChange={(open) => {
        setIsEditOpen(open);
        if (!open) {
          setSelectedSegment(null);
          editForm.reset();
        }
      }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit Segment</DialogTitle>
            <DialogDescription>
              Update segment details and rules
            </DialogDescription>
          </DialogHeader>
          <Form {...editForm}>
            <form onSubmit={editForm.handleSubmit(onEditSubmit)} className="space-y-4">
              <FormField
                control={editForm.control}
                name="name"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Segment Name</FormLabel>
                    <FormControl>
                      <Input placeholder="Active Users" {...field} data-testid="input-edit-segment-name" />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={editForm.control}
                name="description"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Description (Optional)</FormLabel>
                    <FormControl>
                      <Textarea
                        placeholder="Users who have opened an email in the last 30 days"
                        {...field}
                        data-testid="textarea-edit-segment-description"
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={editForm.control}
                name="definitionJson"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Rules (JSON)</FormLabel>
                    <FormControl>
                      <Textarea
                        placeholder='{"status": "active", "country": "US"}'
                        className="font-mono text-sm"
                        {...field}
                        data-testid="textarea-edit-segment-rules"
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setIsEditOpen(false)}>
                  Cancel
                </Button>
                <Button type="submit" disabled={updateMutation.isPending} data-testid="button-update-segment">
                  {updateMutation.isPending ? "Saving..." : "Save Changes"}
                </Button>
              </DialogFooter>
            </form>
          </Form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
