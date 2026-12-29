import {
  defineMigration,
  isDeepStrictEqual,
  RevertRefusedError,
} from '@jrposada/server-migrations/migration';

import { plan } from './plan.ts';

/** Equal except for what every insert sets anew: `_id` and the timestamps. */
function hasPlanContent(document: Record<string, unknown>): boolean {
  const { _id, createdAt, updatedAt } = plan;
  return isDeepStrictEqual({ ...document, _id, createdAt, updatedAt }, plan);
}

export default defineMigration({
  type: 'data',

  async up({ db, session, log }) {
    const plans = db.collection('trainingplans');
    const existing = await plans.findOne({ id: plan.id }, { session });
    if (!existing) {
      await plans.insertOne(plan, { session });
      return { inserted: true };
    }

    if (!hasPlanContent(existing)) {
      throw new Error(`a different training plan "${plan.id}" already exists.`);
    }
    log(`training plan "${plan.id}" already exists: leaving it as it is.`);
    return { inserted: false };
  },

  async down({ db, session, log, state }) {
    if (!state.inserted) {
      log(`training plan "${plan.id}" was there before: leaving it in place.`);
      return;
    }

    // Enrolled users' sessions and benchmarks need the plan.
    const enrollment = await db
      .collection('planenrollments')
      .findOne({ planId: plan.id }, { session });
    if (enrollment) {
      throw new RevertRefusedError(
        `plan enrollments reference training plan "${plan.id}".`
      );
    }

    const plans = db.collection('trainingplans');
    const existing = await plans.findOne({ _id: plan._id }, { session });
    if (!existing || !hasPlanContent(existing)) {
      throw new RevertRefusedError(
        `training plan "${plan.id}" was changed or deleted since.`
      );
    }
    await plans.deleteOne({ _id: plan._id }, { session });
  },
});
