import type { BillingProvider } from "./provider";
import type { BillingApplicationConfig, CustomerPortalResult } from "./types";
import type { BillingAccountStore } from "./storage/contracts";
import { BillingApplicationError } from "./errors";
import { requireBillingManager } from "./membership";

type PortalDependencies = {
	accountStore: BillingAccountStore;
	provider: Pick<BillingProvider, "createCustomerPortalSession">;
	config: Pick<BillingApplicationConfig, "wwwBaseUrl">;
};

const ASCII_CONTROL_CHARACTER = /[\u0000-\u001F\u007F]/;

export function isValidBillingPortalReturnPath(returnPath: string): boolean {
	return (
		returnPath.startsWith("/") &&
		!returnPath.startsWith("//") &&
		!returnPath.includes("\\") &&
		!ASCII_CONTROL_CHARACTER.test(returnPath)
	);
}

function resolveBillingPortalReturnUrl(returnPath: string, wwwBaseUrl: string): string {
	if (!isValidBillingPortalReturnPath(returnPath)) {
		throw new BillingApplicationError("bad_request");
	}
	let baseUrl: URL;
	let resolved: URL;
	try {
		baseUrl = new URL(wwwBaseUrl);
		resolved = new URL(returnPath, baseUrl);
	} catch {
		throw new BillingApplicationError("bad_request");
	}
	if (resolved.origin !== baseUrl.origin) {
		throw new BillingApplicationError("bad_request");
	}
	return resolved.toString();
}

export async function createCustomerPortalSession(
	deps: PortalDependencies,
	userId: string,
	returnPath = "/billing",
	selectedOrganizationId?: string,
): Promise<CustomerPortalResult> {
	const returnUrl = resolveBillingPortalReturnUrl(returnPath, deps.config.wwwBaseUrl);
	const organizationId = await requireBillingManager(deps, userId, selectedOrganizationId);
	const polarCustomerId = await deps.accountStore.readOrganizationPolarCustomerId(organizationId);
	if (!polarCustomerId) {
		throw new BillingApplicationError("billing_customer_not_found");
	}

	return await deps.provider.createCustomerPortalSession({
		polarCustomerId,
		returnUrl,
	});
}
