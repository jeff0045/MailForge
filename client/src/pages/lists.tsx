import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Link } from "wouter";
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
import { Plus, Users, MoreHorizontal, Trash2, UserPlus, Pencil } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { List, InsertList } from "@shared/schema";

const listFormSchema = z.object({
  name: z.string().min(1, "List name is required"),
  description: z.string().optional(),
});

type ListFormValues = z.infer<typeof listFormSchema>;

export default function ListsPage() {
  const [isOpen, setIsOpen] = useState(false);
  const [editingList, setEditingList] = useState<List | null>(null);
  const { toast } = useToast();

  const { data: lists, isLoading } = useQuery<List[]>({
    queryKey: ["/api/lists"],
  });

  const form = useForm<ListFormValues>({
    resolver: zodResolver(listFormSchema),
    defaultValues: {
      name: "",
      description: "",
    },
  });

  const createMutation = useMutation({
    mutationFn: (data: InsertList) => apiRequest("POST", "/api/lists", data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/lists"] });
      setIsOpen(false);
      form.reset();
      toast({
        title: "List created",
        description: "The list has been created successfully.",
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
    mutationFn: (id: number) => apiRequest("DELETE", `/api/lists/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/lists"] });
      toast({
        title: "List deleted",
        description: "The list has been deleted.",
      });
    },
  });

  const editMutation = useMutation({
    mutationFn: (data: { id: number; name: string; description?: string }) =>
      apiRequest("PATCH", `/api/lists/${data.id}`, { name: data.name, description: data.description }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/lists"] });
      setEditingList(null);
      toast({
        title: "List updated",
        description: "The list has been updated successfully.",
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

  const editForm = useForm<ListFormValues>({
    resolver: zodResolver(listFormSchema),
    defaultValues: {
      name: "",
      description: "",
    },
  });

  const openEditDialog = (list: List) => {
    editForm.reset({
      name: list.name,
      description: list.description || "",
    });
    setEditingList(list);
  };

  const onEditSubmit = (data: ListFormValues) => {
    if (editingList) {
      editMutation.mutate({ id: editingList.id, ...data });
    }
  };

  const onSubmit = (data: ListFormValues) => {
    createMutation.mutate(data as InsertList);
  };

  const columns = [
    {
      key: "name",
      header: "List Name",
      render: (list: List) => (
        <Link href={`/lists/${list.id}`} className="flex items-center gap-3 hover-elevate rounded-md p-1 -m-1 cursor-pointer" data-testid={`link-list-${list.id}`}>
          <div className="flex h-8 w-8 items-center justify-center rounded-md bg-primary/10 text-primary">
            <Users className="h-4 w-4" />
          </div>
          <div>
            <p className="font-medium text-primary hover:underline">{list.name}</p>
            <p className="text-xs text-muted-foreground truncate max-w-[300px]">
              {list.description || "No description"}
            </p>
          </div>
        </Link>
      ),
    },
    {
      key: "contactCount",
      header: "Contacts",
      render: (list: List) => (
        <div className="flex items-center gap-2">
          <Users className="h-4 w-4 text-muted-foreground" />
          <span className="font-medium">{(list.contactCount || 0).toLocaleString()}</span>
        </div>
      ),
    },
    {
      key: "createdAt",
      header: "Created",
      render: (list: List) => (
        <span className="text-sm text-muted-foreground">
          {new Date(list.createdAt).toLocaleDateString()}
        </span>
      ),
    },
    {
      key: "actions",
      header: "",
      className: "w-[50px]",
      render: (list: List) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" data-testid={`button-list-actions-${list.id}`}>
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem 
              onClick={() => openEditDialog(list)}
              data-testid={`button-edit-list-${list.id}`}
            >
              <Pencil className="h-4 w-4 mr-2" />
              Edit
            </DropdownMenuItem>
            <DropdownMenuItem data-testid={`button-add-contacts-${list.id}`}>
              <UserPlus className="h-4 w-4 mr-2" />
              Add Contacts
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => deleteMutation.mutate(list.id)}
              className="text-destructive"
              data-testid={`button-delete-list-${list.id}`}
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
        title="Contact Lists"
        description="Organize your contacts into lists for targeted campaigns"
        actions={
          <Dialog open={isOpen} onOpenChange={setIsOpen}>
            <DialogTrigger asChild>
              <Button data-testid="button-create-list">
                <Plus className="h-4 w-4 mr-2" />
                Create List
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Create List</DialogTitle>
                <DialogDescription>
                  Create a new contact list for your campaigns
                </DialogDescription>
              </DialogHeader>
              <Form {...form}>
                <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
                  <FormField
                    control={form.control}
                    name="name"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>List Name</FormLabel>
                        <FormControl>
                          <Input placeholder="VIP Customers" {...field} data-testid="input-list-name" />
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
                            placeholder="High-value customers who purchased in the last 30 days"
                            {...field}
                            data-testid="textarea-list-description"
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
                    <Button type="submit" disabled={createMutation.isPending} data-testid="button-submit-list">
                      {createMutation.isPending ? "Creating..." : "Create List"}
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
        data={lists || []}
        isLoading={isLoading}
        getRowKey={(list) => list.id}
        emptyMessage="No lists yet. Create your first contact list."
        emptyIcon={<Users className="h-6 w-6 text-muted-foreground" />}
      />

      <Dialog open={!!editingList} onOpenChange={(open) => !open && setEditingList(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit List</DialogTitle>
            <DialogDescription>
              Update the list name and description
            </DialogDescription>
          </DialogHeader>
          <Form {...editForm}>
            <form onSubmit={editForm.handleSubmit(onEditSubmit)} className="space-y-4">
              <FormField
                control={editForm.control}
                name="name"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>List Name</FormLabel>
                    <FormControl>
                      <Input placeholder="VIP Customers" {...field} data-testid="input-edit-list-name" />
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
                        placeholder="High-value customers who purchased in the last 30 days"
                        {...field}
                        data-testid="textarea-edit-list-description"
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setEditingList(null)}>
                  Cancel
                </Button>
                <Button type="submit" disabled={editMutation.isPending} data-testid="button-save-list">
                  {editMutation.isPending ? "Saving..." : "Save Changes"}
                </Button>
              </DialogFooter>
            </form>
          </Form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
