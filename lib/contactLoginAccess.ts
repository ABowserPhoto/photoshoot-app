/**
 * Portal visibility for one agency.
 * The client row's user_id is the legacy agency login and counts as primary.
 * A contact login sees only bookings assigned to that contact, unless the contact is primary.
 * Prices are available to every login in the agency. The tier name is not part of that payload.
 */

export type AgencyLoginContact = {
  id: string;
  userId: string | null;
  isPrimary: boolean;
  fromSource?: boolean;
};

export type BookingVisibilityRow = {
  clientId: string;
  contactId: string | null;
};

export const CLIENT_RATE_COLUMNS = [
  "item_key",
  "label_de",
  "label_en",
  "unit",
  "price_net_cents",
  "sort_order",
  "active",
] as const;

export function isAgencyPrimaryLogin(input: {
  userId: string;
  clientUserId: string | null;
  contacts: readonly AgencyLoginContact[];
}): boolean {
  if (input.clientUserId && input.clientUserId === input.userId) {
    return true;
  }
  return input.contacts.some((contact) => contact.isPrimary && contact.userId === input.userId);
}

export function viewerContactId(input: {
  userId: string;
  contacts: readonly AgencyLoginContact[];
}): string | null {
  return input.contacts.find((contact) => contact.userId === input.userId)?.id ?? null;
}

export function canSeeAgencyBooking(input: {
  userId: string;
  clientUserId: string | null;
  contacts: readonly AgencyLoginContact[];
  booking: BookingVisibilityRow;
  agencyId: string;
}): boolean {
  if (input.booking.clientId !== input.agencyId) {
    return false;
  }
  const inAgency =
    input.clientUserId === input.userId ||
    input.contacts.some((contact) => contact.userId === input.userId);
  if (!inAgency) {
    return false;
  }
  if (
    isAgencyPrimaryLogin({
      userId: input.userId,
      clientUserId: input.clientUserId,
      contacts: input.contacts,
    })
  ) {
    return true;
  }
  const contactId = viewerContactId({ userId: input.userId, contacts: input.contacts });
  return Boolean(contactId) && input.booking.contactId === contactId;
}

export function canSeeAgencyPrices(input: {
  userId: string;
  clientUserId: string | null;
  contacts: readonly AgencyLoginContact[];
}): boolean {
  return (
    input.clientUserId === input.userId ||
    input.contacts.some((contact) => contact.userId === input.userId)
  );
}

export type LoginMergePlan = {
  agencyUserId: string | null;
  contactUserIds: Record<string, string>;
  unplacedUserId: string | null;
};

/**
 * Both client-level logins survive a merge. The target agency login stays on the client.
 * The source agency login moves onto a contact that does not already have one.
 */
export function planAgencyLoginMerge(input: {
  sourceClientUserId: string | null;
  targetClientUserId: string | null;
  contacts: readonly AgencyLoginContact[];
}): LoginMergePlan {
  const contactUserIds: Record<string, string> = {};
  for (const contact of input.contacts) {
    if (contact.userId) {
      contactUserIds[contact.id] = contact.userId;
    }
  }
  const used = new Set(Object.values(contactUserIds));
  let agencyUserId = input.targetClientUserId;
  if (agencyUserId) {
    used.add(agencyUserId);
  }

  const place = (userId: string | null) => {
    if (!userId || used.has(userId)) {
      return null;
    }
    const openContact = [...input.contacts]
      .filter((contact) => !contactUserIds[contact.id])
      .sort((left, right) => {
        const sourceScore = Number(right.fromSource === true) - Number(left.fromSource === true);
        if (sourceScore !== 0) {
          return sourceScore;
        }
        return Number(right.isPrimary) - Number(left.isPrimary);
      })[0];
    if (openContact) {
      contactUserIds[openContact.id] = userId;
      used.add(userId);
      return null;
    }
    if (!agencyUserId) {
      agencyUserId = userId;
      used.add(userId);
      return null;
    }
    return userId;
  };

  const unplacedUserId = place(input.sourceClientUserId);
  return { agencyUserId, contactUserIds, unplacedUserId };
}
