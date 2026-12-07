import { createClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";

import { createDriveFolder, createGmailDraft, uploadFilesToDrive } from "@/lib/google";
import {
  buildFinalizeShootEmailHtml,
  buildFinalizeShootEmailPlainText,
  buildFinalizeShootEmailSubject,
  buildSeparateInvoiceEmailHtml,
  buildSeparateInvoiceEmailPlainText,
  buildSeparateInvoiceEmailSubject,
} from "@/lib/finalizeShootEmail";
import { loadClientForInvoiceLink, saveInvoiceLexofficeContact } from "@/lib/lexofficeClientLink";
import { resolveInvoiceLexofficeContactId } from "@/lib/lexofficeInvoiceContact";
import { createLexofficeInvoice, getLexofficePdfBuffer } from "@/lib/lexoffice";
import type { LexofficeInvoiceLineItem } from "@/lib/lexoffice";
import { resolveDeliverablesPath } from "@/lib/photosPaths";
import { getAuthRole } from "@/lib/server/getAuthRole";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const INVOICE_SENT_STATUS = "Invoice Sent";
const SEND_EMAIL_STATUS = "Send Email";
const DEFAULT_TAX_RATE = 19;

type ClientAddressInput =
  | string
  | {
      street?: string;
      zip?: string;
      city?: string;
      country?: string;
      countryCode?: string;
    };

type FinalizeShootLineItemInput = {
  name?: string;
  quantity?: number;
  price?: number;
  taxRate?: number;
};

function parseSkipInvoice(value: unknown): boolean {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
  }
  return false;
}

type FinalizeShootBody = {
  taskId?: string;
  shootName?: string;
  invoiceName?: string;
  billingEntityName?: string;
  clientName?: string;
  contactFirstName?: string;
  /** Preferred: contact person email for gallery delivery. */
  contactEmail?: string;
  /** @deprecated Prefer contactEmail. */
  clientEmail?: string;
  /** Preferred: gallery CC list. */
  ccEmails?: string;
  /** @deprecated Prefer ccEmails. */
  clientEmailCc?: string;
  photoshootType?: string;
  shootLocation?: string;
  photoshootDate?: string;
  clientAddress?: ClientAddressInput;
  addressSupplement?: string;
  galleryLink?: string;
  hasSeparateInvoiceEmail?: boolean | string | number | null;
  /** Preferred: billing entity email for separate invoice draft. */
  billingEmail?: string;
  /** @deprecated Prefer billingEmail. */
  invoiceEmailAddress?: string;
  lineItems?: FinalizeShootLineItemInput[];
  taxRate?: number;
  taxType?: "net" | "gross" | string;
  lexofficeContactId?: string;
  skipInvoice?: boolean | string | number | null;
  localFolderName?: string;
};

function parseTruthyFlag(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
  }
  if (typeof value === "number") return value === 1;
  return false;
}

function getSupabaseAdmin() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!supabaseUrl || !key) {
    return null;
  }
  return createClient(supabaseUrl, key, { auth: { persistSession: false } });
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sanitizeFileName(value: string): string {
  return value.trim().replace(/[<>:"/\\|?*\r\n]+/g, "_").slice(0, 120) || "invoice";
}

function parseClientAddress(clientAddress: ClientAddressInput | undefined) {
  if (typeof clientAddress === "string") {
    const trimmed = clientAddress.trim();
    return trimmed ? { street: trimmed, countryCode: "" } : { countryCode: "" };
  }

  if (!clientAddress || typeof clientAddress !== "object") {
    return { countryCode: "" };
  }

  const countryCodeRaw =
    typeof clientAddress.countryCode === "string" ? clientAddress.countryCode.trim().toUpperCase() : "";
  const country =
    typeof clientAddress.country === "string" ? clientAddress.country.trim() : undefined;

  return {
    street: typeof clientAddress.street === "string" ? clientAddress.street.trim() : undefined,
    zip: typeof clientAddress.zip === "string" ? clientAddress.zip.trim() : undefined,
    city: typeof clientAddress.city === "string" ? clientAddress.city.trim() : undefined,
    country,
    // Prefer explicit countryCode; otherwise pass country through for Lexoffice resolution.
    countryCode: countryCodeRaw || country || "",
  };
}

function parseLineItems(
  rawItems: FinalizeShootLineItemInput[] | undefined,
  fallbackTaxRate: number,
  shootName: string
): LexofficeInvoiceLineItem[] {
  const items = (Array.isArray(rawItems) ? rawItems : [])
    .map((item) => {
      const name = typeof item.name === "string" ? item.name.trim() : "";
      if (!name) {
        return null;
      }

      const quantity = Number(item.quantity);
      const price = Number(item.price);
      const taxRate = Number.isFinite(Number(item.taxRate)) ? Number(item.taxRate) : fallbackTaxRate;

      if (!Number.isFinite(quantity) || quantity <= 0) {
        throw new Error(`Invalid quantity for line item "${name}".`);
      }
      if (!Number.isFinite(price)) {
        throw new Error(`Invalid price for line item "${name}".`);
      }

      return {
        name,
        quantity,
        price,
        taxRate,
      };
    })
    .filter((item): item is LexofficeInvoiceLineItem => Boolean(item));

  if (items.length > 0) {
    return items;
  }

  return [
    {
      name: `Photoshoot: ${shootName}`,
      quantity: 1,
      price: 0,
      taxRate: fallbackTaxRate,
    },
  ];
}

function parseRequestBody(body: FinalizeShootBody) {
  const taskId = typeof body.taskId === "string" ? body.taskId.trim() : "";
  const shootName = typeof body.shootName === "string" ? body.shootName.trim() : "";
  const billingEntityName =
    (typeof body.billingEntityName === "string" ? body.billingEntityName.trim() : "") ||
    (typeof body.invoiceName === "string" ? body.invoiceName.trim() : "");
  const invoiceName = billingEntityName;
  const clientName = typeof body.clientName === "string" ? body.clientName.trim() : "";
  const contactFirstName =
    typeof body.contactFirstName === "string" ? body.contactFirstName.trim() : "";
  // Gallery/deliverables always go to the contact person — never the billing inbox.
  const contactEmail =
    (typeof body.contactEmail === "string" ? body.contactEmail.trim() : "") ||
    (typeof body.clientEmail === "string" ? body.clientEmail.trim() : "");
  const ccEmails =
    (typeof body.ccEmails === "string" ? body.ccEmails.trim() : "") ||
    (typeof body.clientEmailCc === "string" ? body.clientEmailCc.trim() : "");
  const photoshootType = typeof body.photoshootType === "string" ? body.photoshootType.trim() : "";
  const shootLocation = typeof body.shootLocation === "string" ? body.shootLocation.trim() : "";
  const photoshootDate = typeof body.photoshootDate === "string" ? body.photoshootDate.trim() : "";
  const addressSupplement =
    typeof body.addressSupplement === "string" ? body.addressSupplement.trim() : "";
  const galleryLink = typeof body.galleryLink === "string" ? body.galleryLink.trim() : "";
  const hasSeparateInvoiceEmail = parseTruthyFlag(body.hasSeparateInvoiceEmail);
  // Separate invoice draft goes only to the billing entity address.
  const billingEmail =
    (typeof body.billingEmail === "string" ? body.billingEmail.trim() : "") ||
    (typeof body.invoiceEmailAddress === "string" ? body.invoiceEmailAddress.trim() : "");
  const taxRate = Number.isFinite(Number(body.taxRate)) ? Number(body.taxRate) : DEFAULT_TAX_RATE;
  const taxType =
    typeof body.taxType === "string" && body.taxType.trim().toLowerCase() === "gross"
      ? ("gross" as const)
      : ("net" as const);
  const lexofficeContactId =
    typeof body.lexofficeContactId === "string" ? body.lexofficeContactId.trim() : "";
  const skipInvoice = parseSkipInvoice(body.skipInvoice);
  const localFolderName =
    typeof body.localFolderName === "string" ? body.localFolderName.trim() : "";

  if (!taskId) {
    throw new Error("taskId is required.");
  }
  if (!shootName) {
    throw new Error("shootName is required.");
  }
  if (!localFolderName) {
    throw new Error("localFolderName is required.");
  }
  if (!skipInvoice && !invoiceName) {
    throw new Error("invoiceName / billingEntityName is required.");
  }
  if (!contactEmail) {
    throw new Error("contactEmail is required for the gallery delivery draft.");
  }
  if (hasSeparateInvoiceEmail && !skipInvoice && !billingEmail) {
    throw new Error("billingEmail is required when hasSeparateInvoiceEmail is true.");
  }

  return {
    taskId,
    shootName,
    invoiceName,
    billingEntityName: billingEntityName || invoiceName,
    clientName,
    contactFirstName,
    contactEmail,
    clientEmail: contactEmail,
    ccEmails,
    clientEmailCc: ccEmails,
    photoshootType,
    shootLocation,
    photoshootDate,
    clientAddress: parseClientAddress(body.clientAddress),
    addressSupplement,
    galleryLink,
    hasSeparateInvoiceEmail,
    billingEmail,
    invoiceEmailAddress: billingEmail,
    lineItems: parseLineItems(body.lineItems, taxRate, shootName),
    taxRate,
    taxType,
    lexofficeContactId,
    skipInvoice,
    localFolderName,
    deliverablesPath: resolveDeliverablesPath(localFolderName),
  };
}

export async function POST(request: Request) {
  const auth = await getAuthRole();
  if (!auth.authenticated) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const supabase = getSupabaseAdmin();
  if (!supabase) {
    return NextResponse.json(
      { error: "Supabase admin client is not configured. Set SUPABASE_SERVICE_ROLE_KEY." },
      { status: 503 }
    );
  }

  let body: FinalizeShootBody;
  try {
    body = (await request.json()) as FinalizeShootBody;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  let input: ReturnType<typeof parseRequestBody>;
  try {
    input = parseRequestBody(body);
  } catch (error) {
    return NextResponse.json({ error: toErrorMessage(error) }, { status: 400 });
  }

  const parentFolderId = process.env.GOOGLE_DRIVE_PARENT_FOLDER_ID?.trim() || undefined;
  let currentStep = "validate-request";

  try {
    currentStep = "google-drive-create-folder";
    console.info(`[finalize-shoot] Step 1: Creating Drive folder for task ${input.taskId}`);
    const driveFolder = await createDriveFolder(input.shootName, parentFolderId);
    const googleDriveLink = driveFolder.webViewLink.trim();
    // Prefer an explicit pre-set gallery URL; otherwise use the freshly created Drive folder.
    const effectiveGalleryLink = input.galleryLink.trim() || googleDriveLink;

    // Persist gallery/drive links immediately so the Kanban/edit UI can show them
    // even if a later invoice/email step fails.
    currentStep = "supabase-save-gallery-link";
    {
      const { error: galleryUpdateError } = await supabase
        .from("tasks")
        .update({
          google_drive_link: googleDriveLink,
          gallery_link: effectiveGalleryLink,
          updated_at: new Date().toISOString(),
        })
        .eq("id", input.taskId);
      if (galleryUpdateError) {
        console.warn(
          `[finalize-shoot] Could not persist gallery_link for task ${input.taskId}:`,
          galleryUpdateError.message
        );
      } else {
        console.info(
          `[finalize-shoot] Saved gallery_link for task ${input.taskId}: ${effectiveGalleryLink}`
        );
      }
    }

    currentStep = "google-drive-upload-photos";
    console.info(
      `[finalize-shoot] Uploading deliverables from ${input.deliverablesPath} to Drive folder ${driveFolder.id} for task ${input.taskId}`
    );
    const driveUpload = await uploadFilesToDrive(driveFolder.id, input.deliverablesPath);
    console.info(
      `[finalize-shoot] Uploaded ${driveUpload.uploadedCount} file(s) to Drive for task ${input.taskId}`
    );

    let pdfBuffer: Buffer | undefined;
    let invoice:
      | {
          id: string;
          documentFileId: string | null;
          resourceUri: string | null;
          invoiceViewUrl: string;
          voucherNumber: string | null;
        }
      | undefined;

    if (!input.skipInvoice) {
      currentStep = "lexoffice-create-invoice";
      console.info(`[finalize-shoot] Step 2: Creating Lexoffice invoice for task ${input.taskId}`);
      const galleryRemark = `Foto-Galerie / Photo gallery:\n${effectiveGalleryLink}`;

      // Lexoffice contact email: billing inbox when split, otherwise contact person.
      const lexofficeEmail =
        input.hasSeparateInvoiceEmail && input.billingEmail
          ? input.billingEmail
          : input.contactEmail;
      const invoiceName = input.billingEntityName || input.invoiceName;
      const linkedClient = await loadClientForInvoiceLink(supabase, {
        taskId: input.taskId,
        billingName: invoiceName,
      });
      const resolvedContact = await resolveInvoiceLexofficeContactId({
        knownLexofficeId: linkedClient?.lexofficeId || input.lexofficeContactId,
        email: lexofficeEmail,
        invoiceName,
        contactPersonName: input.clientName || undefined,
        addressSupplement: input.addressSupplement || undefined,
        ...input.clientAddress,
        allowCreate: Boolean(linkedClient),
      });
      const lexofficeContactId = resolvedContact.lexofficeId?.trim() ?? "";

      if (
        !linkedClient &&
        !lexofficeContactId &&
        lexofficeEmail.trim().length >= 3 &&
        invoiceName.trim()
      ) {
        throw new Error(
          "This booking is not linked to a client, so a Lexware contact was not created. Link the booking to a client before finalizing."
        );
      }

      if (linkedClient && lexofficeContactId && lexofficeContactId !== linkedClient.lexofficeId) {
        const saved = await saveInvoiceLexofficeContact(supabase, linkedClient.id, lexofficeContactId);
        if (!saved) {
          throw new Error(
            resolvedContact.created
              ? "The Lexware contact was created, but its id could not be saved on this client, so the invoice was not created."
              : "This Lexware contact is already linked to another client. It was not saved on this client, and a duplicate was not created."
          );
        }
      }

      invoice = await createLexofficeInvoice({
        client: {
          invoiceName,
          email: lexofficeEmail,
          contactPersonName: input.clientName || undefined,
          addressSupplement: input.addressSupplement || undefined,
          ...input.clientAddress,
          ...(lexofficeContactId ? { contactId: lexofficeContactId } : {}),
        },
        lineItems: input.lineItems,
        taxType: input.taxType,
        finalize: true,
        introduction: `Rechnung für ${input.shootName}`,
        remark: galleryRemark,
      });

      if (!invoice.documentFileId) {
        throw new Error("Lexoffice invoice was created but no documentFileId was returned.");
      }

      currentStep = "lexoffice-download-pdf";
      console.info(`[finalize-shoot] Step 3: Downloading Lexoffice PDF for task ${input.taskId}`);
      pdfBuffer = await getLexofficePdfBuffer(invoice.documentFileId);
    } else {
      console.info(`[finalize-shoot] Skipping Lexoffice steps for task ${input.taskId} (skipInvoice=true)`);
    }

    const invoiceRecipient =
      input.hasSeparateInvoiceEmail && input.billingEmail ? input.billingEmail : input.contactEmail;
    const draftInvoiceSeparately = !input.skipInvoice && Boolean(pdfBuffer);

    currentStep = "gmail-create-draft";
    console.info(
      `[finalize-shoot] Creating Gmail draft(s) for task ${input.taskId}${
        draftInvoiceSeparately
          ? ` (gallery→${input.contactEmail}; invoice→${invoiceRecipient} via billing mailbox)`
          : ` (gallery→${input.contactEmail})`
      }`
    );
    const subject = buildFinalizeShootEmailSubject({
      photoshootType: input.photoshootType,
      companyName: input.billingEntityName || input.invoiceName,
      shootLocation: input.shootLocation,
      shootName: input.shootName,
    });
    const htmlBody = buildFinalizeShootEmailHtml({
      googleDriveLink,
      // The invoice PDF is its own billing-mailbox draft, never attached to the gallery mail.
      includeInvoiceNote: false,
      photoshootType: input.photoshootType,
    });
    const plainTextFallback = buildFinalizeShootEmailPlainText({
      googleDriveLink,
      includeInvoiceNote: false,
    });
    // Gallery / deliverables stay in the studio mailbox, to the contact person (+ CC).
    const gmailDraft = await createGmailDraft(
      input.contactEmail,
      subject,
      htmlBody,
      undefined,
      undefined,
      {
        plainTextFallback,
        ...(input.ccEmails ? { cc: input.ccEmails } : {}),
        mailbox: "workspace",
      }
    );

    let invoiceGmailDraftId: string | null = null;
    if (draftInvoiceSeparately && pdfBuffer) {
      currentStep = "gmail-create-invoice-draft";
      const invoiceNumber = invoice?.voucherNumber?.trim() || invoice?.id || "Rechnung";
      const billingEntityName = input.billingEntityName || input.invoiceName || "Kunde";
      const shootLocation = input.shootLocation?.trim() || "";
      const invoiceSubject = buildSeparateInvoiceEmailSubject({
        billingEntityName,
        invoiceNumber,
        shootLocation,
        photoshootDate: input.photoshootDate,
      });
      const invoiceHtml = buildSeparateInvoiceEmailHtml({
        billingEntityName,
        invoiceNumber,
        shootLocation,
        photoshootDate: input.photoshootDate,
        invoiceViewUrl: invoice?.invoiceViewUrl,
      });
      const invoicePlain = buildSeparateInvoiceEmailPlainText({
        billingEntityName,
        invoiceNumber,
        shootLocation,
        photoshootDate: input.photoshootDate,
        invoiceViewUrl: invoice?.invoiceViewUrl,
      });
      // Invoice → billing inbox when split, otherwise the contact email. Always from Monie.
      const invoiceDraft = await createGmailDraft(
        invoiceRecipient,
        invoiceSubject,
        invoiceHtml,
        pdfBuffer,
        `Invoice-${sanitizeFileName(invoiceNumber)}.pdf`,
        { plainTextFallback: invoicePlain, mailbox: "billing" }
      );
      invoiceGmailDraftId = invoiceDraft.id;
    }

    const nextStatus = input.skipInvoice ? SEND_EMAIL_STATUS : INVOICE_SENT_STATUS;

    currentStep = "supabase-update-task";
    console.info(`[finalize-shoot] Updating task ${input.taskId} in Supabase`);
    const { error: updateError } = await supabase
      .from("tasks")
      .update({
        ...(invoice?.id
          ? {
              lexoffice_invoice_id: invoice.id,
              lexoffice_document_file_id: invoice.documentFileId ?? null,
              invoice_date: new Date().toISOString(),
              invoice_paid: false,
              is_paid: false,
            }
          : {}),
        google_drive_link: googleDriveLink,
        gallery_link: effectiveGalleryLink,
        status: nextStatus,
        updated_at: new Date().toISOString(),
      })
      .eq("id", input.taskId);

    if (updateError) {
      throw new Error(`Supabase task update failed: ${updateError.message}`);
    }

    return NextResponse.json({
      success: true,
      taskId: input.taskId,
      status: nextStatus,
      skippedInvoice: input.skipInvoice,
      googleDriveFolderId: driveFolder.id,
      googleDriveLink,
      galleryLink: effectiveGalleryLink,
      driveUploadedCount: driveUpload.uploadedCount,
      driveUploadedFiles: driveUpload.fileNames,
      lexofficeInvoiceId: invoice?.id ?? null,
      lexofficeDocumentFileId: invoice?.documentFileId ?? null,
      lexofficeResourceUri: invoice?.resourceUri ?? null,
      lexofficeInvoiceViewUrl: invoice?.invoiceViewUrl ?? null,
      gmailDraftId: gmailDraft.id,
      invoiceGmailDraftId,
      separateInvoiceEmail: Boolean(invoiceGmailDraftId),
    });
  } catch (error) {
    const message = toErrorMessage(error);
    console.error(`[finalize-shoot] Failed during step "${currentStep}" for task ${input.taskId}:`, message);
    return NextResponse.json(
      {
        error: message,
        step: currentStep,
        taskId: input.taskId,
      },
      { status: 500 }
    );
  }
}
