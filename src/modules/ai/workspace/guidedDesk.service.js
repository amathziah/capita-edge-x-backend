import aiReadModelService from './readModel.service.js';

const FREELANCER_DESK_CONFIG = {
    invoices: {
        domain: 'invoices',
        label: 'Get Paid',
        shortLabel: 'Invoices',
        specialistLabel: 'Collections',
        component: 'ai_domain_invoices',
        description: 'Overdue invoices and quick actions to get paid faster.',
        promptDescription: 'View overdue invoices and create follow-ups.',
        views: [
            { id: 'overdue', label: 'Overdue' },
            { id: 'quick', label: 'Quick Create' }
        ]
    },
    payments: {
        domain: 'payments',
        label: 'Money In',
        shortLabel: 'Payments',
        specialistLabel: 'Receipts',
        component: 'ai_domain_payments',
        description: 'Recent payments received and monthly summary.',
        promptDescription: 'Check what payments have come in this month.',
        views: [
            { id: 'recent', label: 'Recent' },
            { id: 'monthly', label: 'This Month' }
        ]
    },
    expenses: {
        domain: 'expenses',
        label: 'Money Out',
        shortLabel: 'Expenses',
        specialistLabel: 'Spend',
        component: 'ai_domain_expenses',
        description: 'This month expenses and top categories.',
        promptDescription: 'See where your money is going.',
        views: [
            { id: 'overview', label: 'This Month' },
            { id: 'categories', label: 'Categories' }
        ]
    }
};

const FULL_DESK_CONFIG = {
    invoices: {
        domain: 'invoices',
        label: 'Invoice Workspace',
        shortLabel: 'Invoices',
        specialistLabel: 'Collections Desk',
        component: 'ai_domain_invoices',
        description: 'Overdue queue, outstanding receivables, recent invoices, and top debtors.',
        promptDescription: 'Use the invoice workspace to review receivables, identify risk, and decide who to follow up with first.',
        views: [
            { id: 'overview', label: 'Overview' },
            { id: 'overdue', label: 'Overdue Queue' },
            { id: 'recent', label: 'Recent Invoices' },
            { id: 'debtors', label: 'Top Debtors' }
        ]
    },
    payments: {
        domain: 'payments',
        label: 'Payments Workspace',
        shortLabel: 'Payments',
        specialistLabel: 'Payments Desk',
        component: 'ai_domain_payments',
        description: 'Recent receipts, monthly collections, pending items, and cash-in visibility.',
        promptDescription: 'Use the payments workspace to confirm what came in, what is still pending, and whether collections are improving.',
        views: [
            { id: 'overview', label: 'Overview' },
            { id: 'recent', label: 'Recent Payments' },
            { id: 'monthly', label: 'This Month' },
            { id: 'pending', label: 'Pending Items' }
        ]
    },
    expenses: {
        domain: 'expenses',
        label: 'Expenses Workspace',
        shortLabel: 'Expenses',
        specialistLabel: 'Spend Desk',
        component: 'ai_domain_expenses',
        description: 'Spend overview, recent expenses, top categories, and cost pressure.',
        promptDescription: 'Use the expenses workspace to understand where money is going and which categories need tighter control.',
        views: [
            { id: 'overview', label: 'Overview' },
            { id: 'recent', label: 'Recent Expenses' },
            { id: 'categories', label: 'Top Categories' },
            { id: 'monthly', label: 'This Month' }
        ]
    },
    compliance: {
        domain: 'compliance',
        label: 'Compliance Workspace',
        shortLabel: 'Compliance',
        specialistLabel: 'Compliance Desk',
        component: 'ai_domain_compliance',
        description: 'Urgent tasks, due dates, overdue filings, and compliance workload.',
        promptDescription: 'Use the compliance workspace to see what is due, what is overdue, and what needs attention first.',
        views: [
            { id: 'overview', label: 'Overview' },
            { id: 'urgent', label: 'Urgent Tasks' },
            { id: 'due_this_week', label: 'Due This Week' },
            { id: 'recent', label: 'Recent Tasks' }
        ]
    },
    customers: {
        domain: 'customers',
        label: 'Customer Intelligence',
        shortLabel: 'Customers',
        specialistLabel: 'Customer Desk',
        component: 'ai_domain_customers',
        description: 'Customer revenue, churn risk, and top client insights.',
        promptDescription: 'Use the customer intelligence workspace to understand your client health and identify risks.',
        views: [
            { id: 'overview', label: 'Overview' },
            { id: 'top_clients', label: 'Top Clients' },
            { id: 'risk_analysis', label: 'Risk Analysis' }
        ]
    }
};

/**
 * Desk config is chosen per request from the organization's business type.
 * Freelancers ('solopreneur') get simplified labels for the domains they use
 * most; every other domain falls back to the full desk so tool results for
 * compliance/customers can always be rendered.
 */
const resolveDeskConfig = (businessType) => (
    businessType === 'solopreneur'
        ? { ...FULL_DESK_CONFIG, ...FREELANCER_DESK_CONFIG }
        : FULL_DESK_CONFIG
);

class AIGuidedDeskService {
    getSupportedDomains() {
        return Object.keys(FULL_DESK_CONFIG);
    }

    isSupportedDomain(domain = '') {
        return Boolean(FULL_DESK_CONFIG[String(domain || '').toLowerCase()]);
    }

    getDesk(domain = '', businessType = 'solopreneur') {
        return resolveDeskConfig(businessType)[String(domain || '').toLowerCase()] || null;
    }

    /**
     * @param {object} [options]
     * @param {string} [options.businessType] organization business type (selects desk labels)
     * @param {(method: string, organizationId: string) => Promise<any>} [options.read]
     *        read-model accessor; the orchestrator passes its per-request memoized reader
     */
    async getWorkspace(domain = '', organizationId, view = 'overview', { businessType = 'solopreneur', read = null } = {}) {
        const desk = this.getDesk(domain, businessType);
        if (!desk) {
            throw new Error(`Unsupported AI workspace domain: ${domain}`);
        }

        const loaderMethod = {
            invoices: 'getInvoiceWorkspace',
            payments: 'getPaymentWorkspace',
            expenses: 'getExpenseWorkspace',
            compliance: 'getComplianceWorkspace',
            customers: 'getCustomerPortfolio'
        }[desk.domain];

        if (!loaderMethod) {
            throw new Error(`No workspace loader configured for domain: ${desk.domain}`);
        }
        const workspaceLoader = () => (read
            ? read(loaderMethod, organizationId)
            : aiReadModelService[loaderMethod](organizationId));

        const response = await workspaceLoader();

        return {
            component: desk.component,
            domain: desk.domain,
            label: desk.label,
            specialistLabel: desk.specialistLabel,
            selectedView: view,
            availableViews: desk.views,
            data: {
                ...(response?.data || {}),
                selectedView: view,
                availableViews: desk.views,
                workspaceLabel: desk.label,
                workspaceDomain: desk.domain,
                specialistLabel: desk.specialistLabel,
                guidance: this._buildWorkspaceGuidance(desk.domain, response?.data || {}, view),
                actions: this._getDomainActions(desk.domain)
            },
            meta: {
                ...(response?.meta || {}),
                component: desk.component,
                domain: desk.domain,
                selected_view: view,
                label: desk.label
            }
        };
    }

    _getDomainActions(domain) {
        return [];
    }

    _buildWorkspaceGuidance(domain, data = {}, selectedView = 'overview') {
        const currency = data?.currency || '';
        switch (domain) {
            case 'invoices': {
                const overdueCount = Number(data?.summary?.overdueCount || 0);
                const overdueAmount = Number(data?.summary?.overdueAmount || 0);
                return {
                    title: 'Invoices',
                    summary: overdueCount > 0
                        ? `You have ${overdueCount} overdue invoices worth ${currency} ${overdueAmount.toLocaleString()}.`
                        : 'No overdue invoices. Great!',
                    steps: [],
                    selectedView
                };
            }
            case 'payments': {
                const monthCollected = Number(data?.summary?.collectedThisMonth || 0);
                return {
                    title: 'Money In',
                    summary: monthCollected > 0
                        ? `You've received ${currency} ${monthCollected.toLocaleString()} this month.`
                        : 'No payments recorded this month.',
                    steps: [],
                    selectedView
                };
            }
            case 'expenses': {
                const spendThisMonth = Number(data?.summary?.spendThisMonth || 0);
                return {
                    title: 'Money Out',
                    summary: spendThisMonth > 0
                        ? `You've spent ${currency} ${spendThisMonth.toLocaleString()} this month.`
                        : 'No expenses recorded.',
                    steps: [],
                    selectedView
                };
            }
            case 'compliance': {
                const overdue = Number(data?.summary?.overdueCount || 0);
                const dueThisWeek = Number(data?.summary?.dueThisWeekCount || 0);
                return {
                    title: 'Compliance',
                    summary: overdue > 0
                        ? `${overdue} compliance tasks are overdue${dueThisWeek ? ` and ${dueThisWeek} are due this week` : ''}.`
                        : dueThisWeek > 0 ? `${dueThisWeek} compliance tasks are due this week.` : 'No compliance tasks are overdue or due this week.',
                    steps: [],
                    selectedView
                };
            }
            case 'customers': {
                const count = Array.isArray(data?.customers) ? data.customers.length : 0;
                return {
                    title: 'Customers',
                    summary: count > 0 ? `${count} customers in your portfolio.` : 'No customer insights are available yet.',
                    steps: [],
                    selectedView
                };
            }
            default:
                return null;
        }
    }
}

export default new AIGuidedDeskService();
