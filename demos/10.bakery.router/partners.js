import { Router } from '#modules';

const router = new Router({ prefix: '/api' });

router.addRoute('GET:/partners', async function getPartners() {
  this.response.body = 'partners';
  return this.steps.next();
});

export default router;
