 import { supabase } from '../../../core/database/supabase.js';
import { toDecimal } from '../../../core/lib/financialMath.js';
import analyticsService from '../../analytics/analytics.service.js';
import { mapConfigToFrontend } from '../../../core/utils/configUtils.js';
import {
    attachResolvedInvoiceStatus,
    getDaysOverdue,
    getInvoiceAmounts,
    resolveInvoiceStatus
} from '../../invoices/invoiceStatus.service.js';

const PAGE_SIZE = 1000;

function getMonthKey(date) {
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

function getRecentMonthKeys(count = 3, now = new Date()) {
    return Array.from({ length: count }, (_, index) => {
        const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (count - index - 1), 1));
        return getMonthKey(date);
    });
}

function getCategoryRows(totals, limit = 5) {
    return Object.entries(totals)
        .map(([category, amount]) => ({ category, amount: amount.toNumber() }))
        .sort((a, b) => b.amount - a.amount)
        .slice(0, limit);
}

class AIReadModelService {
    async getAllOrganizationRows(table, organizationId, orderBy = null) {
        if (!organizationId) throw new Error('Organization ID required');

        const rows = [];
        for (let from = 0; ; from += PAGE_SIZE) {
            let query = supabase
                .from(table)
                .select('*')
                .eq('organization_id', organizationId)
                .range(from, from + PAGE_SIZE - 1);
            if (orderBy) query = query.order(orderBy, { ascending: false, nullsFirst: false });
            query = query.order('id', { ascending: true });

            const { data, error } = await query;
            if (error) throw error;
            const page = data || [];
            rows.push(...page);
            if (page.length < PAGE_SIZE) return rows;
        }
    }

    async getOrganizationContext(organizationId) {
        const { data: config, error } = await supabase
            .from('organization_configs')
            .select('*')
            .eq('organization_id', organizationId)
            .maybeSingle();

        if (error) throw error;

        const settings = mapConfigToFrontend(config || {});

        return {
            settings: settings || {},
            currency: settings?.currency || 'INR',
            businessName: settings?.business_name || settings?.businessName || 'your business',
            businessType: settings?.business_type || settings?.businessType || 'solopreneur',
            planTier: settings?.plan_tier || 'starter'
        };
    }

    async getDashboardSnapshot(organizationId) {
        const [{ settings, currency }, statsResult, safeToSpendResult] = await Promise.all([
            this.getOrganizationContext(organizationId),
            analyticsService.getDashboardStats(organizationId).catch(() => null),
            analyticsService.getSafeToSpend(organizationId).catch(() => null)
        ]);

        const stats = statsResult || {
            total_invoices: 0,
            paid_invoices: 0,
            pending_invoices: 0,
            draft_invoices: 0,
            overdue_invoices: 0,
            total_revenue: 0,
            pending_payments: 0,
            overdue_revenue: 0,
            total_customers: 0,
            total_clients: 0,
            total_expenses: 0
        };
        const safeToSpend = safeToSpendResult || {
            safeToSpend: 0,
            cashOnHand: 0,
            totalRevenue: 0,
            totalExpenses: 0,
            currency
        };
        // The available schema has no opening/current bank balance. Historical net
        // payments less expenses are not a verified cash balance, so keep that
        // calculation out of the AI's evidence payload.
        const aiSafeToSpend = {
            ...safeToSpend,
            safeToSpend: null,
            cashOnHand: null,
            cashBalanceAvailable: false,
            unavailableReason: 'No verified current or opening cash balance is recorded.'
        };

        return {
            data: {
                stats: {
                    ...stats,
                    total_clients: stats.total_customers || 0,
                    metric_scope: 'all_time',
                    paid_invoice_total_all_time: stats.total_revenue || 0,
                    recorded_expenses_all_time: stats.total_expenses || 0
                },
                safeToSpend: aiSafeToSpend,
                currency
            },
            meta: {
                source: 'analytics.getDashboardStats+analytics.getSafeToSpend',
                generated_at: new Date().toISOString(),
                organization_id: organizationId,
                currency,
                settings
            }
        };
    }

    async getBusinessAdvisorContext(organizationId, query = '') {
        const lowerQuery = String(query || '').toLowerCase();
        const includesAny = (tokens = []) => tokens.some((token) => lowerQuery.includes(token));
        const asksRecent = includesAny(['recent', 'recently', 'latest', 'this week', 'last week', 'what happened']);
        const needsInvoices = includesAny([
            'invoice', 'invoices', 'receivable', 'receivables', 'collections', 'overdue', 'customer owes'
        ]);
        const needsPayments = includesAny([
            'payment', 'payments', 'collections', 'cash in', 'received', 'receipt'
        ]);
        const needsExpenses = includesAny([
            'expense', 'expenses', 'spend', 'spending', 'cost', 'burn', 'vendor'
        ]);
        const needsCompliance = includesAny([
            'compliance', 'gst', 'tds', 'tax', 'filing', 'deadline', 'return'
        ]);
        const asksBroadBusiness = includesAny([
            'business', 'finance', 'financial', 'focus', 'priority', 'priorities', 'improve',
            'improvement', 'optimize', 'optimise', 'best move', 'how are we doing',
            'how is the business doing', 'biggest risk', 'growth', 'profit', 'runway',
            'cash flow', 'cashflow', 'safe to spend', 'margin', 'overview'
        ]);

        const includeSnapshot = asksBroadBusiness || includesAny([
            'cash flow', 'cashflow', 'safe to spend', 'runway', 'liquidity',
            'business health', 'how are we doing', 'how is the business doing',
            'overall', 'summary', 'full picture', 'overview', 'best move', 'priority'
        ]);
        const includeInvoices = asksBroadBusiness || needsInvoices;
        const includePayments = asksBroadBusiness || needsPayments;
        const includeExpenses = asksBroadBusiness || needsExpenses;
        const includeCompliance = asksBroadBusiness || needsCompliance;
        const includeRecentActivity = asksRecent || asksBroadBusiness;

        const [
            organization,
            snapshot,
            recentActivity,
            invoices,
            payments,
            expenses,
            compliance
        ] = await Promise.all([
            this.getOrganizationContext(organizationId),
            includeSnapshot ? this.getDashboardSnapshot(organizationId).catch(() => null) : Promise.resolve(null),
            includeRecentActivity ? this.getRecentActivity(organizationId).catch(() => null) : Promise.resolve(null),
            includeInvoices ? this.getInvoiceWorkspace(organizationId).catch(() => null) : Promise.resolve(null),
            includePayments ? this.getPaymentWorkspace(organizationId).catch(() => null) : Promise.resolve(null),
            includeExpenses ? this.getExpenseWorkspace(organizationId).catch(() => null) : Promise.resolve(null),
            includeCompliance ? this.getComplianceWorkspace(organizationId).catch(() => null) : Promise.resolve(null)
        ]);

        return {
            data: {
                queryProfile: {
                    asksBroadBusiness,
                    asksRecent,
                    includeSnapshot,
                    includeInvoices,
                    includePayments,
                    includeExpenses,
                    includeCompliance,
                    includeRecentActivity
                },
                business: {
                    name: organization.businessName,
                    type: organization.businessType,
                    currency: organization.currency,
                    planTier: organization.planTier
                },
                snapshot: snapshot?.data || null,
                recentActivity: recentActivity?.data || null,
                invoices: invoices?.data || null,
                payments: payments?.data || null,
                expenses: expenses?.data || null,
                compliance: compliance?.data || null
            },
            meta: {
                source: 'aiReadModel.getBusinessAdvisorContext',
                generated_at: new Date().toISOString(),
                organization_id: organizationId,
                currency: organization.currency,
                domain: 'business_advisor'
            }
        };
    }

    async getInvoiceWorkspace(organizationId) {
        // Fetch every organization invoice so the aggregates are never based on a page.
        const [{ currency }, invoicesRaw] = await Promise.all([
            this.getOrganizationContext(organizationId),
            this.getAllOrganizationRows('invoices', organizationId, 'createdAt')
        ]);

        const invoices = invoicesRaw.map((invoice) => {
            const resolved = attachResolvedInvoiceStatus(invoice);
            const { totalAmount, balanceDue } = getInvoiceAmounts(invoice);
            return {
                id: invoice.id,
                invoiceNumber: invoice.invoiceNumber,
                dueDate: invoice.dueDate || invoice.due_date || null,
                createdAt: invoice.createdAt || invoice.created_at || null,
                buyer: invoice.buyer || null,
                total: totalAmount,
                balanceDue,
                status: resolved.status,
                daysOverdue: getDaysOverdue(invoice)
            };
        });

        const summary = {
            totalInvoices: invoices.length,
            draftCount: 0,
            sentCount: 0,
            paidCount: 0,
            overdueCount: 0,
            totalBilled: 0,
            totalPaidAmount: 0,
            totalOutstanding: 0,
            overdueAmount: 0
        };

        const totals = { billed: toDecimal(0), paid: toDecimal(0), outstanding: toDecimal(0), overdue: toDecimal(0) };
        invoices.forEach((invoice) => {
            totals.billed = totals.billed.plus(invoice.total);
            if (invoice.status === 'draft') summary.draftCount += 1;
            if (invoice.status === 'sent' || invoice.status === 'partially_paid') summary.sentCount += 1;
            if (invoice.status === 'paid') {
                summary.paidCount += 1;
                totals.paid = totals.paid.plus(invoice.total);
            }
            if (invoice.status === 'overdue') {
                summary.overdueCount += 1;
                totals.overdue = totals.overdue.plus(invoice.balanceDue);
            }
            if (['sent', 'partially_paid', 'overdue'].includes(invoice.status)) {
                totals.outstanding = totals.outstanding.plus(invoice.balanceDue);
            }
        });
        summary.totalBilled = totals.billed.toNumber();
        summary.totalPaidAmount = totals.paid.toNumber();
        summary.totalOutstanding = totals.outstanding.toNumber();
        summary.overdueAmount = totals.overdue.toNumber();

        return {
            data: {
                summary,
                recentInvoices: invoices.slice(0, 5),
                overdueInvoices: invoices.filter((invoice) => invoice.status === 'overdue').slice(0, 10),
                topDebtors: this._calculateTopDebtors(invoices),
                currency
            },
            meta: {
                source: 'invoices+invoiceStatus.service',
                generated_at: new Date().toISOString(),
                organization_id: organizationId,
                currency,
                domain: 'invoices',
                rowsScanned: invoices.length
            }
        };
    }

    _calculateTopDebtors(invoices) {
        const debtors = {};
        invoices.forEach((inv) => {
            if (inv.balanceDue > 0 && inv.buyer?.name) {
                const name = inv.buyer.name;
                debtors[name] = (debtors[name] || toDecimal(0)).plus(inv.balanceDue);
            }
        });
        return Object.entries(debtors)
            .map(([name, balanceDue]) => ({ name, balanceDue: balanceDue.toNumber() }))
            .sort((a, b) => b.balanceDue - a.balanceDue)
            .slice(0, 5);
    }

    async getOverdueReceivables(organizationId) {
        const [{ currency }, allInvoices] = await Promise.all([
            this.getOrganizationContext(organizationId),
            this.getAllOrganizationRows('invoices', organizationId, 'dueDate')
        ]);
        const overdueInvoices = allInvoices
            .filter((invoice) => resolveInvoiceStatus(invoice) === 'overdue')
            .map((invoice) => {
                const resolved = attachResolvedInvoiceStatus(invoice);
                const { totalAmount, balanceDue } = getInvoiceAmounts(invoice);
                return {
                    id: invoice.id,
                    invoiceNumber: invoice.invoiceNumber,
                    dueDate: invoice.dueDate || invoice.due_date || null,
                    total: totalAmount,
                    balanceDue,
                    buyer: invoice.buyer || null,
                    status: resolved.status,
                    daysOverdue: getDaysOverdue(invoice)
                };
            })
            .sort((a, b) => b.daysOverdue - a.daysOverdue);

        const ageingTotals = { current: toDecimal(0), near: toDecimal(0), critical: toDecimal(0), totalOverdue: toDecimal(0) };
        for (const invoice of overdueInvoices) {
            ageingTotals.totalOverdue = ageingTotals.totalOverdue.plus(invoice.balanceDue);
            if (invoice.daysOverdue <= 30) ageingTotals.current = ageingTotals.current.plus(invoice.balanceDue);
            else if (invoice.daysOverdue <= 60) ageingTotals.near = ageingTotals.near.plus(invoice.balanceDue);
            else ageingTotals.critical = ageingTotals.critical.plus(invoice.balanceDue);
        }
        const ageing = Object.fromEntries(Object.entries(ageingTotals).map(([key, amount]) => [key, amount.toNumber()]));

        return {
            data: {
                ageing,
                overdueInvoices,
                riskyInvoices: overdueInvoices.slice(0, 5),
                currency,
                summary: {
                    overdueCount: overdueInvoices.length,
                    overdueAmount: ageing.totalOverdue,
                    totalInvoices: allInvoices.length
                }
            },
            meta: {
                source: 'invoices+invoiceStatus.service',
                generated_at: new Date().toISOString(),
                organization_id: organizationId,
                currency
            }
        };
    }

    async getRecentActivity(organizationId) {
        const [{ currency }, invoices, payments, expenses] = await Promise.all([
            this.getOrganizationContext(organizationId),
            supabase.from('invoices').select('*').eq('organization_id', organizationId).order('createdAt', { ascending: false }).limit(5),
            supabase.from('payments').select('*, invoices(buyer)').eq('organization_id', organizationId).order('date', { ascending: false }).limit(5),
            supabase.from('expenses').select('*').eq('organization_id', organizationId).order('date', { ascending: false }).limit(5)
        ]);

        if (invoices.error) throw invoices.error;
        if (payments.error) throw payments.error;
        if (expenses.error) throw expenses.error;

        return {
            data: {
                invoices: (invoices.data || []).map((invoice) => {
                    const resolved = attachResolvedInvoiceStatus(invoice);
                    const { totalAmount, balanceDue } = getInvoiceAmounts(invoice);
                    return {
                        ...invoice,
                        status: resolved.status,
                        total: totalAmount,
                        balanceDue
                    };
                }),
                payments: payments.data || [],
                expenses: expenses.data || [],
                currency
            },
            meta: {
                source: 'invoices+payments+expenses',
                generated_at: new Date().toISOString(),
                organization_id: organizationId,
                currency
            }
        };
    }

    async getPaymentWorkspace(organizationId) {
        const [{ currency }, payments] = await Promise.all([
            this.getOrganizationContext(organizationId),
            this.getAllOrganizationRows('payments', organizationId, 'date')
        ]);
        const now = new Date();
        const currentMonth = getMonthKey(now);
        const recentMonths = getRecentMonthKeys(3, now);
        const summary = {
            totalPayments: payments.length,
            completedCount: 0,
            pendingCount: 0,
            totalCollected: 0,
            currentMonth,
            currentQuarter: `Q${Math.floor(now.getUTCMonth() / 3) + 1} ${now.getUTCFullYear()}`,
            collectedThisMonth: 0
        };

        let totalCollected = toDecimal(0);
        let collectedThisMonth = toDecimal(0);
        let collectedThisQuarter = toDecimal(0);
        let paymentCountThisMonth = 0;
        let paymentCountThisQuarter = 0;
        const monthlyCollected = Object.fromEntries(recentMonths.map((month) => [month, toDecimal(0)]));
        const monthlyPaymentCounts = Object.fromEntries(recentMonths.map((month) => [month, 0]));
        payments.forEach((payment) => {
            const amount = Number(payment.amount || 0);
            if ((payment.status || 'completed') === 'completed') {
                summary.completedCount += 1;
                totalCollected = totalCollected.plus(amount);
                const month = String(payment.date || '').slice(0, 7);
                if (month === currentMonth) {
                    collectedThisMonth = collectedThisMonth.plus(amount);
                    paymentCountThisMonth += 1;
                }
                if (recentMonths.includes(month)) {
                    monthlyCollected[month] = monthlyCollected[month].plus(amount);
                    monthlyPaymentCounts[month] += 1;
                }
                const quarterStartMonth = Math.floor(now.getUTCMonth() / 3) * 3 + 1;
                const quarterStart = `${now.getUTCFullYear()}-${String(quarterStartMonth).padStart(2, '0')}`;
                if (month >= quarterStart && month <= currentMonth) {
                    collectedThisQuarter = collectedThisQuarter.plus(amount);
                    paymentCountThisQuarter += 1;
                }
            } else {
                summary.pendingCount += 1;
            }
        });
        summary.totalCollected = totalCollected.toNumber();
        summary.collectedThisMonth = collectedThisMonth.toNumber();
        summary.collectedThisQuarter = collectedThisQuarter.toNumber();
        summary.paymentCountThisMonth = paymentCountThisMonth;
        summary.paymentCountThisQuarter = paymentCountThisQuarter;

        return {
            data: {
                summary,
                monthlyCollected: recentMonths.map((period) => ({ period, amount: monthlyCollected[period].toNumber(), count: monthlyPaymentCounts[period] })),
                recentPayments: payments.slice(0, 5),
                pendingPayments: payments
                    .filter((payment) => (payment.status || 'completed') !== 'completed')
                    .slice(0, 5),
                currency
            },
            meta: {
                source: 'payments',
                generated_at: new Date().toISOString(),
                organization_id: organizationId,
                currency,
                domain: 'payments'
            }
        };
    }

    async getExpenseWorkspace(organizationId) {
        const [{ currency }, expenses] = await Promise.all([
            this.getOrganizationContext(organizationId),
            this.getAllOrganizationRows('expenses', organizationId, 'date')
        ]);
        const now = new Date();
        const currentMonth = getMonthKey(now);
        const recentMonths = getRecentMonthKeys(3, now);
        const quarterStartMonth = Math.floor(now.getUTCMonth() / 3) * 3 + 1;
        const quarterStart = `${now.getUTCFullYear()}-${String(quarterStartMonth).padStart(2, '0')}`;
        const allTimeCategoryTotals = {};
        const monthCategoryTotals = {};
        const quarterCategoryTotals = {};
        const recentMonthsCategoryTotals = {};
        let totalSpend = toDecimal(0);
        let spendThisMonth = toDecimal(0);
        let spendThisQuarter = toDecimal(0);
        let expenseCountThisMonth = 0;
        let expenseCountThisQuarter = 0;
        const monthlySpend = Object.fromEntries(recentMonths.map((month) => [month, toDecimal(0)]));
        const monthlyExpenseCounts = Object.fromEntries(recentMonths.map((month) => [month, 0]));
        const summary = {
            totalExpenses: expenses.length,
            totalSpend: 0,
            totalSpendAllTime: 0,
            currentMonth,
            currentQuarter: `Q${Math.floor(now.getUTCMonth() / 3) + 1} ${now.getUTCFullYear()}`,
            spendThisMonth: 0,
            expenseCountThisMonth: 0,
            averageExpense: 0
        };

        expenses.forEach((expense) => {
            const amount = toDecimal(expense.amount || 0);
            const category = expense.category || 'Other';
            totalSpend = totalSpend.plus(amount);
            const month = String(expense.date || '').slice(0, 7);
            allTimeCategoryTotals[category] = (allTimeCategoryTotals[category] || toDecimal(0)).plus(amount);
            if (month === currentMonth) {
                spendThisMonth = spendThisMonth.plus(amount);
                expenseCountThisMonth += 1;
                monthCategoryTotals[category] = (monthCategoryTotals[category] || toDecimal(0)).plus(amount);
            }
            if (month >= quarterStart && month <= currentMonth) {
                spendThisQuarter = spendThisQuarter.plus(amount);
                expenseCountThisQuarter += 1;
                quarterCategoryTotals[category] = (quarterCategoryTotals[category] || toDecimal(0)).plus(amount);
            }
            if (Object.hasOwn(monthlySpend, month)) {
                monthlySpend[month] = monthlySpend[month].plus(amount);
                monthlyExpenseCounts[month] += 1;
                recentMonthsCategoryTotals[category] = (recentMonthsCategoryTotals[category] || toDecimal(0)).plus(amount);
            }
        });
        summary.totalSpend = totalSpend.toNumber();
        summary.totalSpendAllTime = summary.totalSpend;
        summary.spendThisMonth = spendThisMonth.toNumber();
        summary.spendThisQuarter = spendThisQuarter.toNumber();
        summary.expenseCountThisMonth = expenseCountThisMonth;
        summary.expenseCountThisQuarter = expenseCountThisQuarter;

        summary.averageExpense = summary.totalExpenses > 0
            ? totalSpend.div(summary.totalExpenses).toDecimalPlaces(2).toNumber()
            : 0;

        const topCategories = getCategoryRows(allTimeCategoryTotals);

        return {
            data: {
                summary,
                recentExpenses: expenses.slice(0, 5),
                topCategories,
                topCategoriesThisMonth: getCategoryRows(monthCategoryTotals),
                topCategoriesThisQuarter: getCategoryRows(quarterCategoryTotals),
                topCategoriesRecentThreeMonths: getCategoryRows(recentMonthsCategoryTotals),
                topCategoriesAllTime: getCategoryRows(allTimeCategoryTotals),
                monthlySpend: recentMonths.map((period) => ({ period, amount: monthlySpend[period].toNumber(), count: monthlyExpenseCounts[period] })),
                currency
            },
            meta: {
                source: 'expenses',
                generated_at: new Date().toISOString(),
                organization_id: organizationId,
                currency,
                domain: 'expenses'
            }
        };
    }

    async getComplianceWorkspace(organizationId) {
        const { data: tasks, error } = await supabase
            .from('compliance_tasks')
            .select('*')
            .eq('organization_id', organizationId)
            .order('due_date', { ascending: true })
            .limit(50);

        if (error) throw error;

        const today = new Date();
        const endOfWeek = new Date(today);
        endOfWeek.setDate(today.getDate() + 7);

        const normalizedTasks = (tasks || []).map((task) => {
            const dueDate = task.due_date || null;
            const due = dueDate ? new Date(dueDate) : null;
            const normalizedStatus = task.status === 'pending' && due && due < today
                ? 'overdue'
                : task.status;

            return {
                ...task,
                status: normalizedStatus
            };
        });

        const summary = {
            totalTasks: normalizedTasks.length,
            pendingCount: normalizedTasks.filter((task) => task.status === 'pending').length,
            overdueCount: normalizedTasks.filter((task) => task.status === 'overdue').length,
            completedCount: normalizedTasks.filter((task) => task.status === 'completed').length,
            dueThisWeekCount: normalizedTasks.filter((task) => {
                if (!task.due_date || task.status === 'completed') return false;
                const due = new Date(task.due_date);
                return due >= today && due <= endOfWeek;
            }).length
        };

        return {
            data: {
                summary,
                urgentTasks: normalizedTasks.filter((task) => ['overdue', 'pending'].includes(task.status)).slice(0, 5),
                dueThisWeekTasks: normalizedTasks.filter((task) => {
                    if (!task.due_date || task.status === 'completed') return false;
                    const due = new Date(task.due_date);
                    return due >= today && due <= endOfWeek;
                }).slice(0, 5),
                recentTasks: normalizedTasks.slice(0, 5)
            },
            meta: {
                source: 'compliance_tasks',
                generated_at: new Date().toISOString(),
                organization_id: organizationId,
                domain: 'compliance'
            }
        };
    }

    async getCustomerPortfolio(organizationId) {
        const [{ currency }, customers] = await Promise.all([
            this.getOrganizationContext(organizationId),
            analyticsService.getCustomerInsights(organizationId)
        ]);

        return {
            data: {
                customers,
                currency
            },
            meta: {
                source: 'analytics.getCustomerInsights',
                generated_at: new Date().toISOString(),
                organization_id: organizationId,
                currency
            }
        };
    }

    async getCustomerDetail(organizationId, customerId) {
        const [{ currency }, intelligence] = await Promise.all([
            this.getOrganizationContext(organizationId),
            analyticsService.getCustomerIntelligence(customerId, organizationId)
        ]);

        return {
            data: {
                intelligence,
                currency
            },
            meta: {
                source: 'analytics.getCustomerIntelligence',
                generated_at: new Date().toISOString(),
                organization_id: organizationId,
                currency,
                customer_id: customerId
            }
        };
    }

    async getBusinessKnowledge(organizationId, query = '') {
        const lowerQuery = String(query || '').toLowerCase();
        
        // Simple keyword-based search for now
        const { data: knowledge, error } = await supabase
            .from('business_knowledge')
            .select('*')
            .eq('organization_id', organizationId);

        if (error) throw error;

        // Simple filtering based on query tokens
        const tokens = lowerQuery.split(/\s+/).filter(t => t.length > 3);
        const filtered = (knowledge || []).filter(item => {
            if (!tokens.length) return true;
            const text = `${item.title} ${item.category} ${item.content} ${(item.tags || []).join(' ')}`.toLowerCase();
            return tokens.some(token => text.includes(token));
        });

        return {
            data: {
                results: filtered.slice(0, 5),
                total: filtered.length
            },
            meta: {
                source: 'business_knowledge',
                query: lowerQuery,
                generated_at: new Date().toISOString()
            }
        };
    }
}

export default new AIReadModelService();
