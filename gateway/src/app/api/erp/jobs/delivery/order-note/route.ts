import { NextResponse } from "next/server";
import { z } from "zod";
import { assertInternalBearer } from "@/lib/auth";
import { env } from "@/lib/env";
import { enqueueJob } from "@/lib/jobs";

const schema = z.object({ orderType:z.string().trim().regex(/^[A-Za-z0-9_-]{1,16}$/),
  orderNumber:z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/), reference:z.string().trim().min(1).max(256),
  note:z.string().trim().min(1).max(8192).refine(value=>value.split(/\r?\n/).filter(line=>line.trim()).every(line=>line.startsWith("Automation:"))) });
export async function POST(request: Request) {
  try {
    assertInternalBearer(request);
    const body = schema.parse(await request.json());
    if (!env.deliveryQueueName) throw new Error("Delivery queue is not configured");
    const result = await enqueueJob({ type:"ERP_APPEND_DELIVERY_ORDER_NOTE",routeKey:"ERP_APPEND_DELIVERY_ORDER_NOTE",
      queueName:env.deliveryQueueName,payload:{...body,orderType:body.orderType.toUpperCase(),orderNumber:body.orderNumber.toUpperCase()} });
    return NextResponse.json(result,{status:202});
  } catch(error) {
    if(error instanceof Response) return error;
    if(error instanceof z.ZodError) return NextResponse.json({error:"Invalid note request"},{status:400});
    console.error("delivery_order_note_enqueue_failed",error instanceof Error ? error.message : "unknown");
    return NextResponse.json({error:"Failed to queue order note"},{status:500});
  }
}
