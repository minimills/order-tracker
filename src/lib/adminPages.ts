import type { IconName } from '../components/Icon'

/** Every Admin page: shown on the Admin home, in the breadcrumbs and in the settings search. */
export type AdminPage = { to: string; permission: string; icon: IconName; title: string; text: string }

/** View-only admin pages (every other admin page needs "edit"). */
export const ADMIN_VIEW_ONLY = new Set(['admin.activity', 'admin.email_log'])

export const ADMIN_PAGES: AdminPage[] = [
  { to: '/admin/users', permission: 'admin.users', icon: 'user' as const, title: 'Users', text: 'Who can sign in, their departments, and what each person can see and do.' },
  { to: '/admin/departments', permission: 'admin.departments', icon: 'factory' as const, title: 'Departments', text: 'Create, rename, reorder and archive departments.' },
  { to: '/admin/timesheets', permission: 'admin.timesheets', icon: 'timer' as const, title: 'Timesheets', text: 'Employees, people without a login, and import of the old timesheet sheets (Excel or CSV).' },
  { to: '/admin/timesheet-rules', permission: 'admin.timesheet_rules', icon: 'timer' as const, title: 'Timesheet Rules', text: 'End of shift, lunch and time without activity for “Still working?” on timers, and different times per person.' },
  { to: '/admin/budgets', permission: 'admin.budgets', icon: 'money' as const, title: 'Budgets', text: 'Yearly budgets for revenue, freight, incoming freight, subscriptions and payroll, and the list of subscriptions.' },
  { to: '/admin/subscriptions', permission: 'admin.subscriptions', icon: 'receipt' as const, title: 'Subscriptions', text: 'Default reminder days before renewals, when they go out, and the hourly reminder job.' },
  { to: '/admin/payroll', permission: 'admin.payroll', icon: 'money' as const, title: 'Payroll Settings', text: 'Overtime threshold, banked overtime, vacation and sick day rules, statutory holiday pay, PEI minimums.' },
  { to: '/admin/machine-types', permission: 'admin.machine_types', icon: 'cog' as const, title: 'Machine Types', text: 'Names, codes and next serial numbers.' },
  { to: '/admin/machine-lifecycle', permission: 'admin.machine_lifecycle', icon: 'wrench' as const, title: 'Machine Lifecycle', text: 'Warranty lengths, refurbishment stages and checklists, “Refurbished from” on documents.' },
  { to: '/admin/dropdowns', permission: 'admin.dropdowns', icon: 'dropdown' as const, title: 'Dropdown Lists', text: 'Voltage, delivery equipment, freight and payment types, notice categories.' },
  { to: '/admin/stages', permission: 'admin.stages', icon: 'tag' as const, title: 'Stage Names', text: 'Rename what people see for each stage, for example “Ready / testing”.' },
  { to: '/admin/checklists', permission: 'admin.checklists', icon: 'checklist' as const, title: 'Checklists', text: 'Final check templates: general items for every machine, plus extras per machine type.' },
  { to: '/admin/build-checklists', permission: 'admin.build_checklists', icon: 'checklist' as const, title: 'Build Checklists', text: 'Parts and tasks per machine type for Fabrication, Sandblasting, Powder coating and Assembly.' },
  { to: '/admin/production', permission: 'admin.production', icon: 'boards' as const, title: 'Production', text: 'Stages every new production board starts with, their departments, and board settings.' },
  { to: '/admin/production-assignments', permission: 'admin.production_assignments', icon: 'users' as const, title: 'Production Assignments', text: 'Default people per production stage (optionally per machine type or department), put on cards and tasks automatically.' },
  { to: '/admin/templates', permission: 'admin.templates', icon: 'template' as const, title: 'Templates', text: 'The commissioning certificate text, with placeholders such as {customer_name}.' },
  { to: '/admin/ce', permission: 'admin.ce', icon: 'template' as const, title: 'Declaration of Conformity', text: 'CE / EU declaration template, settings and the register of issued declarations.' },
  { to: '/admin/chat', permission: 'admin.chat', icon: 'chat' as const, title: 'Chat Channels', text: 'Department, group and other channels: rename, archive, members. Private chats are not shown.' },
  { to: '/admin/holidays', permission: 'admin.holidays', icon: 'calendar' as const, title: 'Company Holidays', text: 'PEI statutory holidays (imported every year), company holidays and office closures. Used for ship dates.' },
  { to: '/admin/email', permission: 'admin.email', icon: 'inbox' as const, title: 'Email', text: 'Mailbox set-up, test email, automatic sending and phone notification keys.' },
  { to: '/admin/dashboard-charts', permission: 'admin.dashboard_charts', icon: 'pulse' as const, title: 'Dashboard Charts', text: 'Green, amber and red targets for the gauges, and the charts a new dashboard starts with.' },
  { to: '/admin/dashboard-templates', permission: 'admin.dashboards', icon: 'home' as const, title: 'Dashboard Templates', text: 'Starting dashboards for people or departments, and locked dashboards.' },
  { to: '/admin/freight', permission: 'admin.freight', icon: 'truck' as const, title: 'Freight Settings', text: 'Broker fee, handling rates, insurance rule, margin buttons, pick-up locations and shipping agents.' },
  { to: '/admin/calendar', permission: 'admin.calendar', icon: 'calendar' as const, title: 'Calendar', text: 'The Service / Training team that service and training calendar entries are shared with.' },
  { to: '/admin/email-signatures', permission: 'admin.email_signatures', icon: 'mail' as const, title: 'Email Signatures', text: 'Signature templates for emails to customers: mandatory or optional, for everyone or chosen people, groups or departments, with an end date.' },
  { to: '/admin/customer-tracking', permission: 'admin.customer_tracking', icon: 'truck' as const, title: 'Customer Tracking', text: 'The public page where customers follow their order with a code: address, how long codes work, serial numbers, limits, email text, download the page.' },
  { to: '/admin/email-templates', permission: 'admin.email_templates', icon: 'template' as const, title: 'Email Templates', text: 'Default subject and CC of the commissioning certificate and service report emails.' },
  { to: '/admin/email-log', permission: 'admin.email_log', icon: 'list' as const, title: 'Email Log', text: 'Every email sent, with Resend.' },
  { to: '/admin/automations', permission: 'admin.automations', icon: 'bolt' as const, title: 'Automations', text: 'Everyone’s automations: pause or edit, limits, templates, and automations of people who were removed.' },
  { to: '/admin/groups', permission: 'admin.groups', icon: 'users' as const, title: 'Groups', text: 'Groups of people (for example Procurement, Techs) for sharing boards and notifications.' },
  { to: '/admin/board-templates', permission: 'admin.board_templates', icon: 'template' as const, title: 'Board Templates', text: 'Stages, labels and checklists new boards can start with.' },
  { to: '/admin/order-defaults', permission: 'admin.order_defaults', icon: 'receipt' as const, title: 'Order Defaults', text: 'Currency, voltage, crate and payment due days for new orders.' },
  { to: '/admin/scheduling', permission: 'admin.scheduling', icon: 'calendar' as const, title: 'Scheduling', text: 'Working days, buffer, and how machines are built. Holidays are in Company Holidays.' },
  { to: '/admin/records', permission: 'admin.records', icon: 'records' as const, title: 'Orders, Customers and Machines', text: 'Edit any field, or archive a record.' },
  { to: '/admin/serials', permission: 'admin.serials', icon: 'hash' as const, title: 'Serial Numbers', text: 'Correct a single serial number, or renumber a machine type.' },
  { to: '/admin/board', permission: 'admin.board', icon: 'queue' as const, title: 'Shop Queue', text: 'Move an order to a set place in the queue, or renumber the whole queue.' },
  { to: '/admin/alerts', permission: 'admin.alerts', icon: 'bell' as const, title: 'Alert Settings', text: 'How many days in advance alerts appear.' },
  { to: '/admin/company', permission: 'admin.company', icon: 'building' as const, title: 'Company Details', text: 'Name, address and logo for printouts.' },
  { to: '/admin/import', permission: 'admin.import', icon: 'download' as const, title: 'Import and Backup', text: 'Import orders from a spreadsheet, or download a full backup.' },
  { to: '/admin/archive', permission: 'admin.archive', icon: 'archive' as const, title: 'Archive', text: 'Restore archived records, or delete them permanently.' },
  { to: '/admin/files', permission: 'admin.files', icon: 'image' as const, title: 'File Storage', text: 'Photos and files in Cloudflare R2: set-up check, upload limits, photo size, storage used and permanently deleting archived files.' },
  { to: '/admin/status', permission: 'admin.status', icon: 'pulse' as const, title: 'System Status', text: 'Health of the database, email, phone push, scheduled jobs and calendar sync; storage used and recent errors.' },
  { to: '/admin/activity', permission: 'admin.activity', icon: 'history' as const, title: 'Activity', text: 'Every change: who made it, what changed and when.' },
]
