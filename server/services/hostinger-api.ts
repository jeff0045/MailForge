const HOSTINGER_BASE_URL = "https://developers.hostinger.com";

interface CatalogItem {
  id: number;
  name: string;
  category: string;
  price: number;
  currency: string;
  billing_period: string;
  price_item_id: number;
}

interface PaymentMethod {
  id: number;
  name: string;
  type: string;
  is_default: boolean;
}

interface OrderResponse {
  id: number;
  status: string;
  total: number;
  currency: string;
  items: Array<{
    name: string;
    quantity: number;
    price: number;
  }>;
}

interface VirtualMachine {
  id: number;
  hostname: string;
  state: string;
  ipv4: Array<{
    id: number;
    address: string;
    ptr?: string;
  }>;
  ipv6?: Array<{
    id: number;
    address: string;
    ptr?: string;
  }>;
}

interface PtrRecordResponse {
  success: boolean;
  hostname?: string;
  message?: string;
}

export class HostingerApiService {
  private apiToken: string;

  constructor() {
    this.apiToken = process.env.HOSTINGER_API_KEY || "";
  }

  private get headers() {
    return {
      "Authorization": `Bearer ${this.apiToken}`,
      "Content-Type": "application/json",
    };
  }

  isConfigured(): boolean {
    return !!this.apiToken;
  }

  async getCatalog(category?: string, name?: string): Promise<CatalogItem[]> {
    const params = new URLSearchParams();
    if (category) params.append("category", category);
    if (name) params.append("name", name);
    
    const queryString = params.toString() ? `?${params.toString()}` : "";
    const response = await fetch(
      `${HOSTINGER_BASE_URL}/api/billing/v1/catalog${queryString}`,
      { headers: this.headers }
    );

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Failed to fetch catalog: ${response.status} ${error}`);
    }

    const data = await response.json();
    return data.data || data;
  }

  async searchCatalogForIPv4(): Promise<CatalogItem | null> {
    try {
      const catalog = await this.getCatalog("VPS");
      const ipv4Item = catalog.find(
        (item) =>
          item.name.toLowerCase().includes("ipv4") ||
          item.name.toLowerCase().includes("ip address") ||
          item.name.toLowerCase().includes("additional ip")
      );
      return ipv4Item || null;
    } catch (error) {
      console.error("Error searching catalog for IPv4:", error);
      throw error;
    }
  }

  async getPaymentMethods(): Promise<PaymentMethod[]> {
    const response = await fetch(
      `${HOSTINGER_BASE_URL}/api/billing/v1/payment-methods`,
      { headers: this.headers }
    );

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Failed to fetch payment methods: ${response.status} ${error}`);
    }

    const data = await response.json();
    return data.data || data;
  }

  async getDefaultPaymentMethod(): Promise<PaymentMethod | null> {
    const methods = await this.getPaymentMethods();
    return methods.find((m) => m.is_default) || methods[0] || null;
  }

  async placeOrder(
    priceItemId: number,
    paymentMethodId: number,
    quantity: number = 1,
    coupon?: string
  ): Promise<OrderResponse> {
    const body: any = {
      payment_method_id: paymentMethodId,
      price_items: [
        {
          price_item_id: priceItemId,
          quantity: quantity,
        },
      ],
    };

    if (coupon) {
      body.coupon = coupon;
    }

    const response = await fetch(
      `${HOSTINGER_BASE_URL}/api/billing/v1/orders`,
      {
        method: "POST",
        headers: this.headers,
        body: JSON.stringify(body),
      }
    );

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Failed to place order: ${response.status} ${error}`);
    }

    const data = await response.json();
    return data.data || data;
  }

  async purchaseAdditionalIPv4(quantity: number = 1): Promise<{
    order: OrderResponse;
    catalogItem: CatalogItem;
  }> {
    const catalogItem = await this.searchCatalogForIPv4();
    if (!catalogItem) {
      throw new Error("Additional IPv4 product not found in catalog");
    }

    const paymentMethod = await this.getDefaultPaymentMethod();
    if (!paymentMethod) {
      throw new Error("No payment method configured in Hostinger account");
    }

    const order = await this.placeOrder(
      catalogItem.price_item_id,
      paymentMethod.id,
      quantity
    );

    return { order, catalogItem };
  }

  async getVirtualMachines(): Promise<VirtualMachine[]> {
    const response = await fetch(
      `${HOSTINGER_BASE_URL}/api/vps/v1/virtual-machines`,
      { headers: this.headers }
    );

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Failed to fetch VMs: ${response.status} ${error}`);
    }

    const data = await response.json();
    return data.data || data;
  }

  async getVirtualMachine(vmId: string): Promise<VirtualMachine> {
    const response = await fetch(
      `${HOSTINGER_BASE_URL}/api/vps/v1/virtual-machines/${vmId}`,
      { headers: this.headers }
    );

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Failed to fetch VM: ${response.status} ${error}`);
    }

    const data = await response.json();
    return data.data || data;
  }

  async setPtrRecord(vmId: string, hostname: string): Promise<PtrRecordResponse> {
    const response = await fetch(
      `${HOSTINGER_BASE_URL}/api/vps/v1/virtual-machines/${vmId}/ptr-record`,
      {
        method: "PUT",
        headers: this.headers,
        body: JSON.stringify({ hostname }),
      }
    );

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Failed to set PTR record: ${response.status} ${error}`);
    }

    return {
      success: true,
      hostname,
      message: `PTR record set to ${hostname}. Propagation may take up to 24 hours.`,
    };
  }

  async deletePtrRecord(vmId: string): Promise<PtrRecordResponse> {
    const response = await fetch(
      `${HOSTINGER_BASE_URL}/api/vps/v1/virtual-machines/${vmId}/ptr-record`,
      {
        method: "DELETE",
        headers: this.headers,
      }
    );

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Failed to delete PTR record: ${response.status} ${error}`);
    }

    return {
      success: true,
      message: "PTR record deleted successfully",
    };
  }

  async purchaseAndConfigureIP(
    vmId: string,
    hostname: string,
    quantity: number = 1
  ): Promise<{
    order: OrderResponse;
    catalogItem: CatalogItem;
    ptrResult: PtrRecordResponse;
  }> {
    const { order, catalogItem } = await this.purchaseAdditionalIPv4(quantity);
    
    await new Promise((resolve) => setTimeout(resolve, 5000));
    
    const ptrResult = await this.setPtrRecord(vmId, hostname);

    return { order, catalogItem, ptrResult };
  }
}

export const hostingerApiService = new HostingerApiService();
