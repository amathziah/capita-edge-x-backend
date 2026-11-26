import { supabase } from '../../../core/database/supabase.js';
import aiReadModelService from './readModel.service.js';
import aiSemanticSearchService from '../search/semantic.service.js';
import aiActionExecutorService from '../actions/executor.service.js';
import { toDecimal } from '../../../core/lib/financialMath.js';

const TOOL_DEFINITIONS = {
    get_dashboard_snapshot: {
        id: 'get_dashboard_snapshot',
        label: 'Business Snapshot',
        description: 'Retrieves all-time paid-invoice and recorded-expense totals plus customer and receivables counts. Not a monthly/quarterly report, formal profit calculation, or verified cash balance.',
        uiComponent: null,
        category: 'business_health'
    },
    get_recent_activity: {
        id: 'get_recent_activity',
        label: 'Recent Activity',
        description: 'Gets the 5 most recent invoices, payments, and expenses. Use when asked "what happened recently", "recent activity", or "last week updates".',
        uiComponent: null,
        category: 'activity'
    },
    get_invoice_workspace: {
        id: 'get_invoice_workspace',
        label: 'Invoice Workspace',
        description: 'Retrieves outstanding invoices, overdue amounts, AR aging, draft invoices, and top debtors. Use for ANY query mentioning invoices, collections, receivables, or who owes money.',
        uiComponent: 'ai_domain_invoices',
        category: 'invoices'
    },
    get_payment_workspace: {
        id: 'get_payment_workspace',
        label: 'Payment Workspace',
        description: 'Retrieves completed and pending payments, recent receipts, and collections this month. Use for ANY query mentioning payments, money received, cash in, or receipts.',
        uiComponent: 'ai_domain_payments',
        category: 'payments'
    },
    get_expense_workspace: {
        id: 'get_expense_workspace',
        label: 'Expense Workspace',
        description: 'Retrieves all-record expense totals plus separate current-month, current-quarter, and all-time category breakdowns. Use for queries mentioning expense, cost, spend, vendor bills, or outflows. Always label the period for totals and category amounts.',
        uiComponent: 'ai_domain_expenses',
        category: 'expenses'
    },
    get_compliance_workspace: {
        id: 'get_compliance_workspace',
        label: 'Compliance Workspace',
        description: 'Retrieves compliance tasks, upcoming deadlines, and overdue tax filings. Use for queries regarding due dates, pending compliance, gst filing, or overdue compliance tasks.',
        uiComponent: 'ai_domain_compliance',
        category: 'compliance'
    },
    get_knowledge_base: {
        id: 'get_knowledge_base',
        label: 'Business Knowledge',
        description: 'Searches the organization\'s business knowledge using semantic vector similarity and keyword matching. Returns source excerpts. Use for policies, procedures, compliance guidance, support rules, office hours, refunds, and other uploaded business knowledge.',
        uiComponent: null,
        category: 'knowledge',
        supportsSemanticSearch: true
    },
    get_customer_insights: {
        id: 'get_customer_insights',
        label: 'Customer Insights',
        description: 'Gets insights and portfolio health scores across the entire customer base. Use for queries regarding top customers, churn risk, or customer analytics.',
        uiComponent: 'ai_domain_customers',
        category: 'customers'
    },
    get_customer_details: {
        id: 'get_customer_details',
        label: 'Customer Intelligence',
        description: 'Gets advanced intelligence (churn risk, next purchase date) for a specific customer. Use when asking about a specific client or predicting their next purchase.',
        uiComponent: 'ai_domain_customers',
        category: 'customers'
    },
    get_overdue_invoices: {
        id: 'get_overdue_invoices',
        label: 'Overdue Invoices',
        description: 'Retrieves highly critical overdue receivables and their ageing. Use for queries strictly focusing on overdue invoices or risky uncollected cash.',
        uiComponent: 'ai_domain_invoices',
        category: 'invoices'
    },
    get_cash_flow_trend: {
        id: 'get_cash_flow_trend',
        label: 'Cash Flow Trend',
        description: 'Summarizes recorded completed payments and expenses for the requested month, current quarter, or rolling three calendar months. It does not establish bank balance or cash on hand.',
        uiComponent: null,
        category: 'cash_flow'
    },
    get_profitability_analysis: {
        id: 'get_profitability_analysis',
        label: 'Profitability Analysis',
        description: 'Checks whether reliable profit analysis is available. Current records do not contain a complete accounting ledger, so do not infer formal profit or margin from invoice and expense totals.',
        uiComponent: null,
        category: 'business_health'
    },
    get_customer_payment_history: {
        id: 'get_customer_payment_history',
        label: 'Customer Payment History',
        description: 'Retrieves payment history for a specific customer including payment timing and patterns. Use when asking about a specific customer\'s payment behavior.',
        uiComponent: 'ai_domain_customers',
        category: 'customers'
    },
    get_expense_category_breakdown: {
        id: 'get_expense_category_breakdown',
        label: 'Expense Category Breakdown',
        description: 'Returns current-month, current-quarter, and all-time expense categories separately. Use for category analysis and label each amount with its period.',
        uiComponent: 'ai_domain_expenses',
        category: 'expenses'
    },
    get_upcoming_deadlines: {
        id: 'get_upcoming_deadlines',
        label: 'Upcoming Deadlines',
        description: 'Lists all upcoming compliance deadlines and due dates in the next 30 days. Use for questions about what\'s due soon.',
        uiComponent: 'ai_domain_compliance',
        category: 'compliance'
    },
    get_business_metrics_summary: {
        id: 'get_business_metrics_summary',
        label: 'Business Metrics Summary',
        description: 'Comprehensive metrics including KPIs like revenue growth, expense ratio, customer acquisition cost, etc. Use for detailed business analytics.',
        uiComponent: null,
        category: 'business_health'
    },
    predict_cash_shortfall: {
        id: 'predict_cash_shortfall',
        label: 'Cash Shortfall Predictor',
        description: 'Checks whether a reliable 30-day cash forecast is possible. A verified current or opening cash balance is required; do not produce a forecast without it.',
        uiComponent: null,
        category: 'cash_flow'
    },
    get_payment_patterns: {
        id: 'get_payment_patterns',
        label: 'Customer Payment Patterns',
        description: 'Analyzes payment behavior patterns across all customers — who pays on time, who pays late, average delay days, and late-payer risk. Use for questions about which customers are reliable, who to follow up with first, or understanding collection risk.',
        uiComponent: 'ai_domain_customers',
        category: 'customers'
    },
    create_customer: {
        id: 'create_customer',
        label: 'Create Customer',
        description: 'Creates a new customer record in the database. Use this when the user explicitly asks to create or add a new customer.',
        uiComponent: null,
        category: 'customers'
    },
    create_invoice_draft: {
        id: 'create_invoice_draft',
        label: 'Create Draft Invoice',
        description: 'Drafts a new invoice for a customer. Use this when the user asks to create an invoice.',
        uiComponent: null,
        category: 'invoices'
    },
    send_reminder: {
        id: 'send_reminder',
        label: 'Send Invoice Reminder',
        description: 'Sends a collection email or reminder to a customer for an overdue invoice. Use this when the user asks to chase or remind a client.',
        uiComponent: null,
        category: 'invoices'
    }
};

class AIToolRegistryService {
    getToolDefinition(toolId) {
        return TOOL_DEFINITIONS[toolId] || null;
    }

    getAllToolDeclarations() {
        // Expose tool schema for Gemini structured output routing
        return Object.values(TOOL_DEFINITIONS).map(tool => ({
            id: tool.id,
            label: tool.label,
            description: tool.description
        }));
    }

    /**
     * Returns Gemini-compatible functionDeclarations for native tool calling.
     * Args are intentionally minimal — most tools take none; the few that do
     * (customer/knowledge lookup) get a single string parameter.
     */
    getGeminiFunctionDeclarations() {
        const argSchemas = {
            get_customer_details: {
                type: 'object',
                properties: { customerId: { type: 'string', description: 'Customer ID or name to look up.' } }
            },
            get_customer_payment_history: {
                type: 'object',
                properties: { customerId: { type: 'string', description: 'Customer ID or name to look up.' } }
            },
            get_knowledge_base: {
                type: 'object',
                properties: { query: { type: 'string', description: 'The search query for the knowledge base.' } },
                required: ['query']
            },
            create_customer: {
                type: 'object',
                properties: {
                    name: { type: 'string', description: 'Name of the customer or business.' },
                    email: { type: 'string', description: 'Email address of the customer.' },
                    phone: { type: 'string', description: 'Phone number of the customer.' },
                    address: { type: 'string', description: 'Physical address of the customer.' }
                },
                required: ['name']
            },
            create_invoice_draft: {
                type: 'object',
                properties: {
                    customerId: { type: 'string', description: 'ID of the customer.' },
                    customerName: { type: 'string', description: 'Name of the customer. Infer this from the conversation.' },
                    customerEmail: { type: 'string', description: 'Email address of the customer (Required). Ask the user if missing.' },
                    customerAddress: { type: 'string', description: 'Physical address of the customer (Required). Ask the user if missing.' },
                    amount: { type: 'number', description: 'Total amount of the invoice. Infer from items.' },
                    items: {
                        type: 'array',
                        description: 'List of line items for the invoice. Infer description, price, and quantity (default 1) from the user prompt.',
                        items: {
                            type: 'object',
                            properties: {
                                description: { type: 'string', description: 'Item name or description' },
                                quantity: { type: 'number', description: 'Item quantity (default 1)' },
                                price: { type: 'number', description: 'Price per item' }
                            },
                            required: ['description', 'quantity', 'price']
                        }
                    },
                    description: { type: 'string', description: 'General description of the invoice.' }
                },
                required: ['customerName', 'customerEmail', 'customerAddress', 'items']
            },
            send_reminder: {
                type: 'object',
                properties: {
                    invoiceNumber: { type: 'string', description: 'The invoice number to remind them about.' },
                    customerName: { type: 'string', description: 'Name of the customer.' }
                }
            }
        };

        return Object.values(TOOL_DEFINITIONS).map(tool => ({
            name: tool.id,
            description: tool.description,
            parameters: argSchemas[tool.id] || { type: 'object', properties: {} }
        }));
    }

    /**
     * Map a tool ID to its UI workspace component (if any).
     */
    getUiComponent(toolId) {
        return TOOL_DEFINITIONS[toolId]?.uiComponent || null;
    }

    async executeTool(toolId, context = {}, args = {}) {
        const organizationId = context.organizationId;

        switch (toolId) {
            case 'get_dashboard_snapshot':
                return aiReadModelService.getDashboardSnapshot(organizationId);
            case 'get_recent_activity':
                return aiReadModelService.getRecentActivity(organizationId);
            case 'get_invoice_workspace':
                return aiReadModelService.getInvoiceWorkspace(organizationId);
            case 'get_payment_workspace':
                return aiReadModelService.getPaymentWorkspace(organizationId);
            case 'get_expense_workspace':
                return aiReadModelService.getExpenseWorkspace(organizationId);
            case 'get_compliance_workspace':
                return aiReadModelService.getComplianceWorkspace(organizationId);
            case 'get_knowledge_base':
                return aiSemanticSearchService.search(organizationId, args.query || context.query || '');
            case 'get_customer_insights':
                return aiReadModelService.getCustomerPortfolio(organizationId);
            case 'get_customer_details':
                return aiReadModelService.getCustomerDetail(organizationId, args.customerId || context.customerId || null);
            case 'get_overdue_invoices':
                return aiReadModelService.getOverdueReceivables(organizationId);
            
            case 'predict_cash_shortfall':
                return this.predictCashShortfall(organizationId);
            case 'get_payment_patterns':
                return this.getPaymentPatterns(organizationId);
            case 'get_cash_flow_trend':
                return this.getCashFlowTrend(organizationId, context.query || '');
            case 'get_profitability_analysis':
                return this.getProfitabilityAnalysis(organizationId);
            case 'get_customer_payment_history':
                return this.getCustomerPaymentHistory(organizationId, args.customerId);
            case 'get_expense_category_breakdown':
                return this.getExpenseCategoryBreakdown(organizationId);
            case 'get_upcoming_deadlines':
                return this.getUpcomingDeadlines(organizationId);
            case 'get_business_metrics_summary':
                return this.getBusinessMetricsSummary(organizationId);
            case 'create_customer':
                return { data: aiActionExecutorService.prepareAction('create_customer', args) };
            case 'create_invoice_draft':
                return { data: aiActionExecutorService.prepareAction('create_invoice_draft', args) };
            case 'send_reminder':
                return { data: aiActionExecutorService.prepareAction('send_reminder', args) };
            default:
                throw new Error(`Unknown AI tool: ${toolId}`);
        }
    }

    async predictCashShortfall(organizationId) {
        return {
            data: {
                forecastAvailable: false,
                cashBalanceAvailable: false,
                reason: 'A current bank balance or opening cash balance is not recorded, so a cash shortfall forecast cannot be calculated reliably.',
                recommendation: 'Add a verified opening or current cash balance before using a 30-day cash forecast.'
            },
            meta: {
                source: 'predict_cash_shortfall',
                generated_at: new Date().toISOString(),
                organization_id: organizationId,
                domain: 'cash_flow',
                horizon_days: 30
            }
        };
    }

    async getPaymentPatterns(organizationId) {
        const { data: payments, error } = await supabase
            .from('payments')
            .select('customer_id, amount, date, created_at')
            .eq('organization_id', organizationId)
            .order('date', { ascending: false })
            .limit(200);

        if (error || !payments?.length) {
            return {
                data: { patterns: [], summary: { totalCustomers: 0, latePayerCount: 0, onTimeRate: 0 } },
                meta: { source: 'get_payment_patterns', generated_at: new Date().toISOString(), organization_id: organizationId, domain: 'customers' }
            };
        }

        // Group by customer
        const byCustomer = payments.reduce((acc, p) => {
            if (!acc[p.customer_id]) acc[p.customer_id] = [];
            acc[p.customer_id].push(p);
            return acc;
        }, {});

        // Get customer names
        const customerIds = Object.keys(byCustomer);
        const { data: customers } = await supabase
            .from('customers')
            .select('id, name')
            .in('id', customerIds)
            .eq('organization_id', organizationId);

        const nameMap = (customers || []).reduce((acc, c) => { acc[c.id] = c.name; return acc; }, {});

        const patterns = customerIds.map(customerId => {
            const pmts = byCustomer[customerId];
            const totalPaid = pmts.reduce((s, p) => s.plus(p.amount || 0), toDecimal(0));
            const count = pmts.length;
            const avgAmount = count > 0 ? totalPaid.div(count) : toDecimal(0);

            // Classify payment frequency
            const dates = pmts.map(p => new Date(p.date || p.created_at)).sort((a, b) => a - b);
            const gaps = [];
            for (let i = 1; i < dates.length; i++) {
                gaps.push((dates[i] - dates[i - 1]) / (1000 * 60 * 60 * 24));
            }
            const avgGapDays = gaps.length > 0 ? Math.round(gaps.reduce((s, g) => s + g, 0) / gaps.length) : null;
            const reliability = count >= 3 ? (avgGapDays <= 35 ? 'reliable' : avgGapDays <= 60 ? 'slow' : 'irregular') : 'insufficient_data';

            return {
                customerId,
                name: nameMap[customerId] || 'Unknown',
                totalPaid: totalPaid.toDecimalPlaces(0).toNumber(),
                paymentCount: count,
                avgPaymentAmount: avgAmount.toDecimalPlaces(0).toNumber(),
                avgDaysBetweenPayments: avgGapDays,
                reliability,
                lastPaymentDate: dates[dates.length - 1]?.toISOString().slice(0, 10) || null
            };
        }).sort((a, b) => b.totalPaid - a.totalPaid);

        const latePayerCount = patterns.filter(p => p.reliability === 'slow' || p.reliability === 'irregular').length;
        const reliableCount = patterns.filter(p => p.reliability === 'reliable').length;
        const onTimeRate = patterns.length > 0 ? Math.round((reliableCount / patterns.length) * 100) : 0;

        return {
            data: {
                patterns: patterns.slice(0, 10),
                summary: {
                    totalCustomers: patterns.length,
                    reliablePayerCount: reliableCount,
                    latePayerCount,
                    onTimeRate,
                    topPayer: patterns[0] || null
                }
            },
            meta: {
                source: 'get_payment_patterns',
                generated_at: new Date().toISOString(),
                organization_id: organizationId,
                domain: 'customers'
            }
        };
    }

    async getCashFlowTrend(organizationId, query = '') {
        const [payments, expenses] = await Promise.all([
            aiReadModelService.getPaymentWorkspace(organizationId),
            aiReadModelService.getExpenseWorkspace(organizationId)
        ]);
        const collectedByMonth = new Map((payments?.data?.monthlyCollected || []).map((row) => [row.period, row.amount]));
        const spentByMonth = new Map((expenses?.data?.monthlySpend || []).map((row) => [row.period, row.amount]));
        let periods = [...new Set([...collectedByMonth.keys(), ...spentByMonth.keys()])].sort();
        const normalizedQuery = String(query).toLowerCase();
        let periodType = 'rolling_calendar_months';
        let unavailableReason = null;
        if (/this\s+month|monthly/.test(normalizedQuery)) {
            periodType = 'current_calendar_month';
            const currentMonth = new Date().toISOString().slice(0, 7);
            periods = periods.filter((period) => period === currentMonth);
        } else if (/last\s+month|previous\s+month/.test(normalizedQuery)) {
            periodType = 'previous_calendar_month';
            const previousMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
            periods = periods.filter((period) => period === previousMonth);
        } else if (/this\s+quarter|quarter.to.date/.test(normalizedQuery)) {
            periodType = 'current_quarter_to_date';
            const now = new Date();
            const quarterStartMonth = Math.floor(now.getUTCMonth() / 3) * 3 + 1;
            const quarterStart = `${now.getUTCFullYear()}-${String(quarterStartMonth).padStart(2, '0')}`;
            const currentMonth = now.toISOString().slice(0, 7);
            periods = periods.filter((period) => period >= quarterStart && period <= currentMonth);
        } else if (/last\s+quarter|previous\s+quarter|last\s+year|previous\s+year|\bbetween\b/.test(normalizedQuery)) {
            unavailableReason = 'The requested historical cash-flow period is outside the monthly data currently available to this view.';
            periods = [];
        }
        const monthly = periods.map((period) => {
            const cashIn = toDecimal(collectedByMonth.get(period) || 0);
            const cashOut = toDecimal(spentByMonth.get(period) || 0);
            return { period, cashIn: cashIn.toNumber(), cashOut: cashOut.toNumber(), netCashFlow: cashIn.minus(cashOut).toNumber() };
        });
        const cashIn = monthly.reduce((sum, row) => sum.plus(row.cashIn), toDecimal(0));
        const cashOut = monthly.reduce((sum, row) => sum.plus(row.cashOut), toDecimal(0));
        const netCashFlow = cashIn.minus(cashOut);
        const trend = netCashFlow.gt(0) ? 'positive' : netCashFlow.lt(0) ? 'negative' : 'neutral';

        return {
            data: {
                available: !unavailableReason,
                unavailableReason,
                period: { type: periodType, count: periods.length, months: periods },
                monthly,
                cashIn: cashIn.toNumber(),
                cashOut: cashOut.toNumber(),
                netCashFlow: netCashFlow.toNumber(),
                trend,
                cashBalanceAvailable: false,
                currency: payments?.data?.currency || expenses?.data?.currency || null
            },
            meta: {
                source: 'get_cash_flow_trend',
                generated_at: new Date().toISOString(),
                organization_id: organizationId,
                domain: 'cash_flow'
            }
        };
    }

    async getProfitabilityAnalysis(organizationId) {
        const snapshot = await aiReadModelService.getDashboardSnapshot(organizationId);

        const revenue = snapshot?.data?.stats?.total_revenue || 0;
        const totalExpenses = snapshot?.data?.stats?.total_expenses || 0;

        return {
            data: {
                profitAvailable: false,
                paidInvoiceTotalAllTime: revenue,
                recordedExpensesAllTime: totalExpenses,
                reason: 'A complete accounting ledger is not available, so profit and margin cannot be derived reliably from invoice and expense records alone.'
            },
            meta: {
                source: 'get_profitability_analysis',
                generated_at: new Date().toISOString(),
                organization_id: organizationId,
                domain: 'business_health'
            }
        };
    }

    async getCustomerPaymentHistory(organizationId, customerId) {
        const { data: payments, error } = await supabase
            .from('payments')
            .select('*')
            .eq('organization_id', organizationId)
            .eq('customer_id', customerId)
            .order('date', { ascending: false })
            .limit(20);

        if (error) throw error;

        const totalPaid = (payments || []).reduce((sum, p) => sum.plus(p.amount || 0), toDecimal(0));
        const paymentCount = (payments || []).length;
        const avgPayment = paymentCount > 0 ? totalPaid.div(paymentCount) : toDecimal(0);

        return {
            data: {
                customerId,
                payments: payments || [],
                totalPaid: totalPaid.toDecimalPlaces(2).toNumber(),
                paymentCount,
                averagePayment: avgPayment.toDecimalPlaces(2).toNumber()
            },
            meta: {
                source: 'payments',
                generated_at: new Date().toISOString(),
                organization_id: organizationId,
                domain: 'customers'
            }
        };
    }

    async getExpenseCategoryBreakdown(organizationId) {
        const workspace = await aiReadModelService.getExpenseWorkspace(organizationId);
        
        return {
            data: {
                categories: workspace?.data?.topCategoriesThisMonth || [],
                allTimeCategories: workspace?.data?.topCategoriesAllTime || [],
                quarterCategories: workspace?.data?.topCategoriesThisQuarter || [],
                totalSpend: workspace?.data?.summary?.totalSpend || 0,
                spendThisMonth: workspace?.data?.summary?.spendThisMonth || 0,
                spendThisQuarter: workspace?.data?.summary?.spendThisQuarter || 0,
                expenseCount: workspace?.data?.summary?.totalExpenses || 0,
                expenseCountThisMonth: workspace?.data?.summary?.expenseCountThisMonth || 0,
                expenseCountThisQuarter: workspace?.data?.summary?.expenseCountThisQuarter || 0
            },
            meta: {
                source: 'get_expense_category_breakdown',
                generated_at: new Date().toISOString(),
                organization_id: organizationId,
                domain: 'expenses'
            }
        };
    }

    async getUpcomingDeadlines(organizationId) {
        const workspace = await aiReadModelService.getComplianceWorkspace(organizationId);
        
        const today = new Date();
        const thirtyDaysLater = new Date(today.getTime() + 30 * 24 * 60 * 60 * 1000);

        const upcoming = (workspace?.data?.urgentTasks || []).filter(task => {
            if (!task.due_date) return false;
            const dueDate = new Date(task.due_date);
            return dueDate >= today && dueDate <= thirtyDaysLater;
        });

        return {
            data: {
                upcoming,
                totalUpcoming: upcoming.length,
                overdueCount: workspace?.data?.summary?.overdueCount || 0,
                dueThisWeek: workspace?.data?.summary?.dueThisWeekCount || 0
            },
            meta: {
                source: 'get_upcoming_deadlines',
                generated_at: new Date().toISOString(),
                organization_id: organizationId,
                domain: 'compliance'
            }
        };
    }

    async getBusinessMetricsSummary(organizationId) {
        const [snapshot, payments, expenses, invoices] = await Promise.all([
            aiReadModelService.getDashboardSnapshot(organizationId),
            aiReadModelService.getPaymentWorkspace(organizationId),
            aiReadModelService.getExpenseWorkspace(organizationId),
            aiReadModelService.getInvoiceWorkspace(organizationId)
        ]);

        const paidInvoiceTotalAllTime = snapshot?.data?.stats?.total_revenue || 0;
        const recordedExpensesAllTime = snapshot?.data?.stats?.total_expenses || 0;
        
        return {
            data: {
                profitAvailable: false,
                paidInvoiceTotalAllTime,
                recordedExpensesAllTime,
                profitUnavailableReason: 'A complete accounting ledger is not available.',
                cashPosition: snapshot?.data?.safeToSpend?.cashBalanceAvailable
                    ? snapshot.data.safeToSpend.safeToSpend
                    : null,
                collectionRate: invoices?.data?.summary?.paidCount || 0,
                pendingPayments: payments?.data?.summary?.pendingCount || 0,
                overdueInvoices: invoices?.data?.summary?.overdueCount || 0,
                totalCustomers: snapshot?.data?.stats?.total_customers || 0
            },
            meta: {
                source: 'get_business_metrics_summary',
                generated_at: new Date().toISOString(),
                organization_id: organizationId,
                domain: 'business_health'
            }
        };
    }
}

export default new AIToolRegistryService();
