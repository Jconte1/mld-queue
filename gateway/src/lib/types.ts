export type VendorId = "specbooks" | "service_fusion";

export type JobType =
  | "ERP_APPEND_DELIVERY_ORDER_NOTE"
  | "GET_CUSTOMER"
  | "GET_OPPORTUNITY"
  | "GET_CONTACT"
  | "GET_STOCK_ITEM"
  | "GET_ITEM_CLASS"
  | "CREATE_OPPORTUNITY"
  | "CREATE_STOCK_ITEM"
  | "UPDATE_OPPORTUNITY"
  | "ERP_GET_ORDER_HEADER"
  | "ERP_GET_PAYMENT_INFO"
  | "ERP_GET_INVENTORY_DETAILS"
  | "ERP_GET_ORDER_SUMMARIES"
  | "ERP_GET_ORDER_SUMMARIES_DELTA"
  | "ERP_GET_ADDRESS_CONTACT"
  | "ERP_GET_ORDER_LAST_MODIFIED"
  | "ERP_GET_ORDER_READY_REPORT"
  | "ERP_GET_CLOSEOUT_INVENTORY_REPORT"
  | "ERP_GET_THANK_YOU_REPORT"
  | "ERP_FIND_DELIVERY_SALES_ORDERS_BY_LINE_REQUESTED_ON"
  | "ERP_GET_DELIVERY_SALES_ORDER_FULL"
  | "ERP_COUNT_OPEN_SALES_ORDERS_WITH_CONTACT"
  | "ERP_GET_DELIVERY_CONTACT"
  | "ERP_UPDATE_DELIVERY_CONFIRMATION_ATTRIBUTES"
  | "ERP_UPDATE_DELIVERY_REQUESTED_DATE"
  | "ERP_UPDATE_DELIVERY_CONTACT_OPT_IN_ATTRIBUTES"
  | "ERP_UPDATE_DELIVERY_PREPAYMENT_HOLD"
  | "ERP_UPDATE_DELIVERY_TEN_DAY_CONFIRMATION"
  | "ERP_MARK_THANK_YOU_SENT"
  | "ERP_VERIFY_CUSTOMER"
  | "ERP_PUT_SALES_INVOICE"
  | "ERP_PUT_CUSTOMER_LOCATION"
  | "ERP_STOCK_ITEM_CLEANUP_RUN"
  | "ERP_SYNC_ACTIVE_VENDORS";

export type JobStatus = "queued" | "processing" | "succeeded" | "failed" | "resolved";

export type JobMessage = {
  jobId: string;
  vendorId: VendorId;
  type: JobType;
  customerId?: string;
  opportunityId?: string;
  idempotencyKey?: string;
  payload?: Record<string, unknown>;
  requestedAt: string;
};

export type EnqueueInput = {
  vendorId?: VendorId;
  type: JobType;
  customerId?: string;
  opportunityId?: string;
  idempotencyKey?: string;
  payload?: Record<string, unknown>;
  routeKey: string;
  queueName?: string;
};
