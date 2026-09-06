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
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { useToast } from "@/hooks/use-toast";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { Plus, Key, MoreHorizontal, Trash2, Copy, Eye, EyeOff } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { ApiKey, InsertApiKey } from "@shared/schema";

const apiKeyFormSchema = z.object({
  name: z.string().min(1, "Name is required"),
  scopes: z.array(z.string()).min(1, "At least one scope is required"),
});

type ApiKeyFormValues = z.infer<typeof apiKeyFormSchema>;

const availableScopes = [
  { id: "nodes:read", label: "Read Nodes" },
  { id: "nodes:write", label: "Write Nodes" },
  { id: "domains:read", label: "Read Domains" },
  { id: "domains:write", label: "Write Domains" },
  { id: "campaigns:read", label: "Read Campaigns" },
  { id: "campaigns:write", label: "Write Campaigns" },
  { id: "templates:read", label: "Read Templates" },
  { id: "templates:write", label: "Write Templates" },
  { id: "contacts:read", label: "Read Contacts" },
  { id: "contacts:write", label: "Write Contacts" },
  { id: "events:read", label: "Read Events" },
  { id: "events:write", label: "Write Events" },
  { id: "suppression:read", label: "Read Suppression" },
  { id: "suppression:write", label: "Write Suppression" },
];

export default function ApiKeysPage() {
  const [isOpen, setIsOpen] = useState(false);
  const [newApiKey, setNewApiKey] = useState<string | null>(null);
  const [visibleKeys, setVisibleKeys] = useState<Set<number>>(new Set());
  const { toast } = useToast();

  const { data: apiKeys, isLoading } = useQuery<ApiKey[]>({
    queryKey: ["/api/api-keys"],
  });

  const form = useForm<ApiKeyFormValues>({
    resolver: zodResolver(apiKeyFormSchema),
    defaultValues: {
      name: "",
      scopes: [],
    },
  });

  const createMutation = useMutation({
    mutationFn: async (data: Omit<InsertApiKey, "key">) => {
      const response = await apiRequest("POST", "/api/api-keys", data);
      return await response.json();
    },
    onSuccess: (data: { key: string }) => {
      queryClient.invalidateQueries({ queryKey: ["/api/api-keys"] });
      setNewApiKey(data.key);
      form.reset();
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
    mutationFn: (id: number) => apiRequest("DELETE", `/api/api-keys/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/api-keys"] });
      toast({
        title: "API key deleted",
        description: "The API key has been revoked.",
      });
    },
  });

  const onSubmit = (data: ApiKeyFormValues) => {
    createMutation.mutate(data);
  };

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text);
    toast({
      title: "Copied",
      description: "API key copied to clipboard.",
    });
  };

  const toggleKeyVisibility = (id: number) => {
    setVisibleKeys((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const closeDialog = () => {
    setIsOpen(false);
    setNewApiKey(null);
    form.reset();
  };

  const columns = [
    {
      key: "name",
      header: "Name",
      render: (apiKey: ApiKey) => (
        <div className="flex items-center gap-3">
          <div className="flex h-8 w-8 items-center justify-center rounded-md bg-primary/10 text-primary">
            <Key className="h-4 w-4" />
          </div>
          <div>
            <p className="font-medium">{apiKey.name}</p>
            <p className="text-xs text-muted-foreground">
              Created {new Date(apiKey.createdAt).toLocaleDateString()}
            </p>
          </div>
        </div>
      ),
    },
    {
      key: "key",
      header: "API Key",
      render: (apiKey: ApiKey) => {
        const isVisible = visibleKeys.has(apiKey.id);
        const displayKey = isVisible
          ? apiKey.key
          : apiKey.key.slice(0, 8) + "..." + apiKey.key.slice(-4);
        return (
          <div className="flex items-center gap-2">
            <code className="text-xs font-mono bg-muted px-2 py-1 rounded">
              {displayKey}
            </code>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => toggleKeyVisibility(apiKey.id)}
              data-testid={`button-toggle-key-${apiKey.id}`}
            >
              {isVisible ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => copyToClipboard(apiKey.key)}
              data-testid={`button-copy-key-${apiKey.id}`}
            >
              <Copy className="h-3 w-3" />
            </Button>
          </div>
        );
      },
    },
    {
      key: "scopes",
      header: "Scopes",
      render: (apiKey: ApiKey) => {
        const scopes = apiKey.scopes as string[];
        return (
          <span className="text-sm text-muted-foreground">
            {scopes?.length || 0} scope{(scopes?.length || 0) !== 1 ? "s" : ""}
          </span>
        );
      },
    },
    {
      key: "lastUsedAt",
      header: "Last Used",
      render: (apiKey: ApiKey) => (
        <span className="text-sm text-muted-foreground">
          {apiKey.lastUsedAt
            ? new Date(apiKey.lastUsedAt).toLocaleDateString()
            : "Never"}
        </span>
      ),
    },
    {
      key: "actions",
      header: "",
      className: "w-[50px]",
      render: (apiKey: ApiKey) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" data-testid={`button-api-key-actions-${apiKey.id}`}>
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              onClick={() => deleteMutation.mutate(apiKey.id)}
              className="text-destructive"
              data-testid={`button-delete-api-key-${apiKey.id}`}
            >
              <Trash2 className="h-4 w-4 mr-2" />
              Revoke Key
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
  ];

  return (
    <div className="space-y-6 p-6">
      <PageHeader
        title="API Keys"
        description="Manage API keys for programmatic access to the platform"
        actions={
          <Dialog open={isOpen || !!newApiKey} onOpenChange={(open) => !open && closeDialog()}>
            <DialogTrigger asChild>
              <Button onClick={() => setIsOpen(true)} data-testid="button-create-api-key">
                <Plus className="h-4 w-4 mr-2" />
                Create API Key
              </Button>
            </DialogTrigger>
            <DialogContent className="max-w-lg">
              {newApiKey ? (
                <>
                  <DialogHeader>
                    <DialogTitle>API Key Created</DialogTitle>
                    <DialogDescription>
                      Copy your API key now. You won't be able to see it again.
                    </DialogDescription>
                  </DialogHeader>
                  <div className="space-y-4">
                    <div className="p-4 bg-muted rounded-md">
                      <code className="text-sm font-mono break-all">{newApiKey}</code>
                    </div>
                    <Button
                      onClick={() => copyToClipboard(newApiKey)}
                      className="w-full"
                      data-testid="button-copy-new-api-key"
                    >
                      <Copy className="h-4 w-4 mr-2" />
                      Copy to Clipboard
                    </Button>
                  </div>
                  <DialogFooter>
                    <Button onClick={closeDialog} data-testid="button-close-api-key-dialog">
                      Done
                    </Button>
                  </DialogFooter>
                </>
              ) : (
                <>
                  <DialogHeader>
                    <DialogTitle>Create API Key</DialogTitle>
                    <DialogDescription>
                      Generate a new API key for external integrations
                    </DialogDescription>
                  </DialogHeader>
                  <Form {...form}>
                    <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
                      <FormField
                        control={form.control}
                        name="name"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>Key Name</FormLabel>
                            <FormControl>
                              <Input
                                placeholder="Production API Key"
                                {...field}
                                data-testid="input-api-key-name"
                              />
                            </FormControl>
                            <FormDescription>
                              A descriptive name to identify this key
                            </FormDescription>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                      <FormField
                        control={form.control}
                        name="scopes"
                        render={() => (
                          <FormItem>
                            <FormLabel>Permissions</FormLabel>
                            <div className="grid grid-cols-2 gap-3 mt-2">
                              {availableScopes.map((scope) => (
                                <FormField
                                  key={scope.id}
                                  control={form.control}
                                  name="scopes"
                                  render={({ field }) => (
                                    <FormItem className="flex items-center gap-2">
                                      <FormControl>
                                        <Checkbox
                                          checked={field.value?.includes(scope.id)}
                                          onCheckedChange={(checked) => {
                                            const newValue = checked
                                              ? [...(field.value || []), scope.id]
                                              : field.value?.filter((v) => v !== scope.id) || [];
                                            field.onChange(newValue);
                                          }}
                                          data-testid={`checkbox-scope-${scope.id}`}
                                        />
                                      </FormControl>
                                      <FormLabel className="text-sm font-normal cursor-pointer">
                                        {scope.label}
                                      </FormLabel>
                                    </FormItem>
                                  )}
                                />
                              ))}
                            </div>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                      <DialogFooter>
                        <Button type="button" variant="outline" onClick={closeDialog}>
                          Cancel
                        </Button>
                        <Button
                          type="submit"
                          disabled={createMutation.isPending}
                          data-testid="button-submit-api-key"
                        >
                          {createMutation.isPending ? "Creating..." : "Create API Key"}
                        </Button>
                      </DialogFooter>
                    </form>
                  </Form>
                </>
              )}
            </DialogContent>
          </Dialog>
        }
      />

      <DataTable
        columns={columns}
        data={apiKeys || []}
        isLoading={isLoading}
        getRowKey={(apiKey) => apiKey.id}
        emptyMessage="No API keys yet. Create one to integrate with external services."
        emptyIcon={<Key className="h-6 w-6 text-muted-foreground" />}
      />
    </div>
  );
}
