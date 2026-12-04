import { createPharmacyRouter } from './pharmacyRoutes.ts';
import { createAsyncRouter, pharmacyDeps } from './routes/shared.ts';
import systemRoutes from './routes/system.ts';
import authRoutes from './routes/auth.ts';
import notificationsRoutes from './routes/notifications.ts';
import dashboardRoutes from './routes/dashboard.ts';
import catalogRoutes from './routes/catalog.ts';
import patientsRoutes from './routes/patients.ts';
import schedulingRoutes from './routes/scheduling.ts';
import clinicalRoutes from './routes/clinical.ts';
import diagnosticsRoutes from './routes/diagnostics.ts';
import inventoryRoutes from './routes/inventory.ts';
import ipdRoutes from './routes/ipd.ts';
import billingRoutes from './routes/billing.ts';
import adminRoutes from './routes/admin.ts';
import auditRoutes from './routes/audit.ts';
import accountingRoutes from './routes/accounting.ts';
import reportsRoutes from './routes/reports.ts';
import hrRoutes from './routes/hr.ts';

// Each module router keeps its full paths (e.g. /patients/:id) and is mounted
// without a prefix, in the order the routes first appeared in the old single file.
const router = createAsyncRouter();

router.use(systemRoutes);
router.use(authRoutes);
router.use(notificationsRoutes);
router.use(dashboardRoutes);
router.use(catalogRoutes);
router.use(patientsRoutes);
router.use(schedulingRoutes);
router.use(clinicalRoutes);
router.use(diagnosticsRoutes);
router.use('/pharmacy', createPharmacyRouter(pharmacyDeps));
router.use(inventoryRoutes);
router.use(ipdRoutes);
router.use(billingRoutes);
router.use(adminRoutes);
router.use(auditRoutes);
router.use(accountingRoutes);
router.use(reportsRoutes);
router.use(hrRoutes);

router.use((_req, res) => {
  res.status(404).json({ error: 'API endpoint not found' });
});

export default router;
