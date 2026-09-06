import { useState, useRef, useMemo, useCallback, memo } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { 
  Upload,
  Users,
  CheckCircle2,
  XCircle,
  AlertCircle,
  Download,
  Loader2,
  DollarSign
} from "lucide-react";
import type { InsertContact, List, Segment, Brand } from "@shared/schema";

const MemoizedSelectItem = memo(function MemoizedSelectItem({ 
  value, 
  children 
}: { 
  value: string; 
  children: React.ReactNode;
}) {
  return <SelectItem value={value}>{children}</SelectItem>;
});

interface ImportContactsDialogProps {
  trigger: React.ReactNode;
  brands?: Brand[];
  lists?: List[];
  segments?: Segment[];
}

export function ImportContactsDialog({ trigger, brands, lists, segments }: ImportContactsDialogProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [hasData, setHasData] = useState(false);
  const [importResults, setImportResults] = useState<{
    success: number;
    imported: number;
    updated: number;
    blocked: number;
    failed: number;
    errors: string[];
    batchId?: string;
    brandId?: number;
    durationMs?: number;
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
  const [selectedBrandId, setSelectedBrandId] = useState<string>("");
  const [importFilename, setImportFilename] = useState<string>("");
  const [importType, setImportType] = useState<"contacts" | "deposits">("contacts");
  const [depositResults, setDepositResults] = useState<{
    totalDeposits: number;
    processedUsers: number;
    matched: number;
    unmatched: number;
    skipped: number;
    errors: string[];
  } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const importDataRef = useRef<string>("");
  const { toast } = useToast();
  
  const contactFields = useMemo(() => [
    { key: "email", label: "Email", required: true },
    { key: "firstName", label: "First Name" },
    { key: "lastName", label: "Last Name" },
    { key: "country", label: "Country" },
    { key: "language", label: "Language" },
  ], []);

  const importMutation = useMutation({
    mutationFn: async (data: { 
      contacts: InsertContact[]; 
      brandId?: number;
      filename?: string;
      listId?: number; 
      newListName?: string;
      segmentId?: number;
      newSegmentName?: string;
    }) => {
      const response = await apiRequest("POST", "/api/contacts/import", data);
      return response.json();
    },
    onSuccess: (data) => {
      setImportResults(data);
      queryClient.invalidateQueries({ queryKey: ["/api/contacts"] });
      queryClient.invalidateQueries({ queryKey: ["/api/lists"] });
      queryClient.invalidateQueries({ queryKey: ["/api/segments"] });
      toast({
        title: "Import Complete",
        description: `${data.imported || 0} imported, ${data.updated || 0} updated${data.durationMs ? ` in ${(data.durationMs / 1000).toFixed(1)}s` : ""}`,
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Import Failed",
        description: error.message || "An error occurred during import.",
        variant: "destructive",
      });
    },
  });

  const depositImportMutation = useMutation({
    mutationFn: async (data: { deposits: Record<string, unknown>[]; filename: string }) => {
      const response = await apiRequest("POST", "/api/contacts/import-deposits", data);
      return response.json();
    },
    onSuccess: (data) => {
      setDepositResults(data);
      queryClient.invalidateQueries({ queryKey: ["/api/contacts"] });
      toast({
        title: "Deposit Import Complete",
        description: `${data.matched} contacts matched with financial data`,
      });
    },
    onError: () => {
      toast({
        title: "Import Failed",
        description: "An error occurred during deposit import.",
        variant: "destructive",
      });
    },
  });

  const handleFileUpload = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    
    setImportFilename(file.name);
    
    const reader = new FileReader();
    reader.onload = (event) => {
      const text = event.target?.result as string;
      importDataRef.current = text;
      if (textareaRef.current) {
        textareaRef.current.value = text;
      }
      setHasData(!!text.trim());
      detectAndMapHeaders(text);
    };
    reader.readAsText(file);
  }, []);

  const detectAndMapHeaders = useCallback((csvText: string) => {
    const lines = csvText.trim().split("\n");
    if (lines.length === 0) return;
    
    const headers = lines[0].split(",").map(h => h.trim().replace(/^"|"$/g, ""));
    setCsvHeaders(headers);
    
    const autoMapping: Record<string, string> = {};
    headers.forEach((header) => {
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
  }, []);

  const parseAndImportCSV = useCallback(() => {
    const csvData = importDataRef.current || textareaRef.current?.value || "";
    const lines = csvData.trim().split("\n");
    if (lines.length < 2) {
      toast({
        title: "Invalid CSV",
        description: "CSV must have a header row and at least one data row.",
        variant: "destructive",
      });
      return;
    }

    const headers = lines[0].split(",").map(h => h.trim().replace(/^"|"$/g, ""));
    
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
  }, [fieldMapping, selectedListId, isCreatingNewList, newListName, selectedSegmentId, isCreatingNewSegment, newSegmentName, selectedBrandId, importFilename, importMutation, toast]);

  const downloadTemplate = useCallback(() => {
    const template = "email,first_name,last_name,country,language\njohn@example.com,John,Doe,CA,en\njane@example.com,Jane,Smith,US,en";
    const blob = new Blob([template], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "contacts_template.csv";
    a.click();
    URL.revokeObjectURL(url);
  }, []);

  const resetDialog = useCallback(() => {
    importDataRef.current = "";
    if (textareaRef.current) {
      textareaRef.current.value = "";
    }
    setHasData(false);
    setImportResults(null);
    setDepositResults(null);
    setCsvHeaders([]);
    setFieldMapping({});
    setImportStep("upload");
    setImportFilename("");
  }, []);

  return (
    <Dialog open={isOpen} onOpenChange={(open) => {
      setIsOpen(open);
      if (!open) resetDialog();
    }}>
      <DialogTrigger asChild>
        {trigger}
      </DialogTrigger>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Import CSV</DialogTitle>
          <DialogDescription>
            Upload CSV files for contacts or deposit data
          </DialogDescription>
        </DialogHeader>
        
        <div className="space-y-4">
          <div className="flex items-center gap-4">
            <span className="text-sm font-medium">Import Type:</span>
            <div className="flex gap-2">
              <Button 
                size="sm" 
                variant={importType === "contacts" ? "default" : "outline"}
                onClick={() => {
                  setImportType("contacts");
                  resetDialog();
                }}
                data-testid="button-import-type-contacts"
              >
                <Users className="h-4 w-4 mr-2" />
                Contacts
              </Button>
              <Button 
                size="sm" 
                variant={importType === "deposits" ? "default" : "outline"}
                onClick={() => {
                  setImportType("deposits");
                  resetDialog();
                }}
                data-testid="button-import-type-deposits"
              >
                <DollarSign className="h-4 w-4 mr-2" />
                Deposits
              </Button>
            </div>
          </div>
          
          {importType === "contacts" && (
            <div className="flex gap-2">
              <Button variant="outline" size="sm" onClick={downloadTemplate} data-testid="button-download-template">
                <Download className="h-4 w-4 mr-2" />
                Download Template
              </Button>
            </div>
          )}
          
          <p className="text-sm text-muted-foreground">
            {importType === "contacts" 
              ? "Upload CSV with contacts. Required column: email. Include 'id' column to enable deposit matching."
              : "Upload CSV with deposits. Required columns: user_id, amount, status. Only 'completed' deposits count."}
          </p>
          
          <div className="border-2 border-dashed rounded-lg p-6 text-center">
            <input
              ref={fileInputRef}
              type="file"
              accept=".csv"
              onChange={handleFileUpload}
              className="hidden"
              data-testid="input-file-upload"
            />
            <Upload className="h-8 w-8 mx-auto mb-2 text-muted-foreground" />
            <p className="text-sm text-muted-foreground mb-2">
              Click to upload or drag and drop
            </p>
            <Button variant="outline" onClick={() => fileInputRef.current?.click()} data-testid="button-choose-file">
              Choose CSV File
            </Button>
          </div>

          <div className="text-sm text-muted-foreground">
            Or paste CSV data directly:
          </div>
          <Textarea
            ref={textareaRef}
            placeholder="email,first_name,last_name&#10;john@example.com,John,Doe"
            defaultValue=""
            onChange={(e) => {
              importDataRef.current = e.target.value;
              const hasContent = !!e.target.value.trim();
              if (hasContent !== hasData) {
                setHasData(hasContent);
              }
            }}
            onBlur={(e) => {
              if (e.target.value.includes("\n")) {
                detectAndMapHeaders(e.target.value);
              }
            }}
            rows={6}
            data-testid="textarea-csv-data"
          />

          {importStep === "mapping" && csvHeaders.length > 0 && (
            <Card className="border-primary/20">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm">Match Columns to Contact Fields</CardTitle>
                <CardDescription className="text-xs">
                  Map your CSV columns to the contact fields
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="grid grid-cols-2 gap-3">
                  {contactFields.map((field) => (
                    <div key={field.key} className="space-y-1">
                      <label className="text-xs font-medium">
                        {field.label} {field.required && <span className="text-destructive">*</span>}
                      </label>
                      <Select
                        value={fieldMapping[field.key] || ""}
                        onValueChange={(value) => {
                          setFieldMapping(prev => ({
                            ...prev,
                            [field.key]: value === "none" ? "" : value
                          }));
                        }}
                      >
                        <SelectTrigger className="h-8 text-xs" data-testid={`select-map-${field.key}`}>
                          <SelectValue placeholder="Choose one..." />
                        </SelectTrigger>
                        <SelectContent>
                          <MemoizedSelectItem value="none">Choose one...</MemoizedSelectItem>
                          {csvHeaders.map((header) => (
                            <MemoizedSelectItem key={header} value={header}>
                              {header}
                            </MemoizedSelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          )}

          <div className="space-y-3 pt-2 border-t">
            <div className="text-sm font-medium">Import for Brand (Recommended)</div>
            <Select
              value={selectedBrandId}
              onValueChange={setSelectedBrandId}
            >
              <SelectTrigger data-testid="select-import-brand">
                <SelectValue placeholder="Select a brand..." />
              </SelectTrigger>
              <SelectContent>
                <MemoizedSelectItem value="none">No brand - shared contacts</MemoizedSelectItem>
                {brands?.map((brand) => (
                  <MemoizedSelectItem key={brand.id} value={String(brand.id)}>
                    {brand.name}
                  </MemoizedSelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              Assigning a brand isolates contacts for that brand's campaigns and suppression rules.
            </p>
          </div>

          <div className="space-y-3 pt-2 border-t">
            <div className="text-sm font-medium">Add to List (Optional)</div>
            <Select
              value={selectedListId}
              onValueChange={(value) => {
                setSelectedListId(value);
                setIsCreatingNewList(value === "new");
                if (value !== "new") setNewListName("");
              }}
            >
              <SelectTrigger data-testid="select-import-list">
                <SelectValue placeholder="No list - import only" />
              </SelectTrigger>
              <SelectContent>
                <MemoizedSelectItem value="none">No list - import only</MemoizedSelectItem>
                <MemoizedSelectItem value="new">Create new list...</MemoizedSelectItem>
                {lists?.map((list) => (
                  <MemoizedSelectItem key={list.id} value={String(list.id)}>
                    {list.name} ({list.contactCount || 0} contacts)
                  </MemoizedSelectItem>
                ))}
              </SelectContent>
            </Select>
            
            {isCreatingNewList && (
              <Input
                placeholder="Enter new list name..."
                value={newListName}
                onChange={(e) => setNewListName(e.target.value)}
                data-testid="input-new-list-name"
              />
            )}
          </div>

          <div className="space-y-3 pt-2 border-t">
            <div className="text-sm font-medium">Add to Segment (Optional)</div>
            <Select
              value={selectedSegmentId}
              onValueChange={(value) => {
                setSelectedSegmentId(value);
                setIsCreatingNewSegment(value === "new");
                if (value !== "new") setNewSegmentName("");
              }}
            >
              <SelectTrigger data-testid="select-import-segment">
                <SelectValue placeholder="No segment - import only" />
              </SelectTrigger>
              <SelectContent>
                <MemoizedSelectItem value="none">No segment - import only</MemoizedSelectItem>
                <MemoizedSelectItem value="new">Create new segment...</MemoizedSelectItem>
                {segments?.map((segment) => (
                  <MemoizedSelectItem key={segment.id} value={String(segment.id)}>
                    {segment.name} ({segment.estimatedCount || 0} contacts)
                  </MemoizedSelectItem>
                ))}
              </SelectContent>
            </Select>
            
            {isCreatingNewSegment && (
              <Input
                placeholder="Enter new segment name..."
                value={newSegmentName}
                onChange={(e) => setNewSegmentName(e.target.value)}
                data-testid="input-new-segment-name"
              />
            )}
            <p className="text-xs text-muted-foreground">
              Imported contacts will be added to the selected segment and/or list for campaign targeting.
            </p>
          </div>

          {importResults && (
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-base">Import Results</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2">
                <div className="flex items-center gap-2 text-green-600">
                  <CheckCircle2 className="h-4 w-4" />
                  {importResults.imported || 0} imported, {importResults.updated || 0} updated
                  {importResults.durationMs && (
                    <span className="text-muted-foreground text-xs">
                      ({(importResults.durationMs / 1000).toFixed(1)}s)
                    </span>
                  )}
                </div>
                {(importResults.blocked || 0) > 0 && (
                  <div className="flex items-center gap-2 text-amber-600">
                    <AlertCircle className="h-4 w-4" />
                    {importResults.blocked} blocked by suppression list
                  </div>
                )}
                {importResults.failed > 0 && (
                  <div className="flex items-center gap-2 text-destructive">
                    <XCircle className="h-4 w-4" />
                    {importResults.failed} failed
                  </div>
                )}
                {importResults.batchId && (
                  <div className="text-xs text-muted-foreground">
                    Batch ID: {importResults.batchId.slice(0, 8)}...
                  </div>
                )}
                {importResults.errors.length > 0 && (
                  <div className="text-xs text-muted-foreground max-h-20 overflow-auto">
                    {importResults.errors.slice(0, 5).map((err, i) => (
                      <p key={i}>{err}</p>
                    ))}
                    {importResults.errors.length > 5 && (
                      <p>...and {importResults.errors.length - 5} more errors</p>
                    )}
                  </div>
                )}
              </CardContent>
            </Card>
          )}

          {depositResults && (
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-base">Deposit Import Results</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2">
                <div className="flex items-center gap-2 text-green-600">
                  <CheckCircle2 className="h-4 w-4" />
                  {depositResults.matched} contacts matched with financial data
                </div>
                <div className="text-xs text-muted-foreground">
                  Total deposits: {depositResults.totalDeposits} | Users: {depositResults.processedUsers}
                </div>
              </CardContent>
            </Card>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => setIsOpen(false)}>
            Cancel
          </Button>
          <Button 
            onClick={() => {
              if (importType === "deposits") {
                const csvData = importDataRef.current || textareaRef.current?.value || "";
                const lines = csvData.trim().split("\n");
                if (lines.length < 2) {
                  toast({
                    title: "Invalid CSV",
                    description: "CSV must have a header row and at least one data row.",
                    variant: "destructive",
                  });
                  return;
                }
                const headers = lines[0].split(",").map(h => h.replace(/"/g, "").trim().toLowerCase());
                const deposits = lines.slice(1).map(line => {
                  const values = line.match(/(".*?"|[^",]+)(?=\s*,|\s*$)/g) || [];
                  const row: Record<string, unknown> = {};
                  headers.forEach((header, index) => {
                    row[header] = values[index]?.replace(/"/g, "").trim() || "";
                  });
                  return row;
                });
                depositImportMutation.mutate({ deposits, filename: importFilename || "deposits.csv" });
              } else {
                parseAndImportCSV();
              }
            }}
            disabled={!hasData || importMutation.isPending || depositImportMutation.isPending}
            data-testid="button-start-import"
          >
            {(importMutation.isPending || depositImportMutation.isPending) ? (
              <>
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                Importing...
              </>
            ) : (
              importType === "deposits" ? "Import Deposits" : "Import Contacts"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
