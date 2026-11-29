import { page } from "fresh";
import { define } from "../../utils.ts";
import { issueFormStamp } from "../../lib/form-stamp.ts";
import Eyebrow from "../../components/common/Eyebrow/Eyebrow.tsx";
import styles from "./login.module.css";
import {
  DECOY_FIELD,
  signUp,
  STAMP_FIELD,
  type Values,
} from "./_lib/signUp.ts";

interface Data {
  errors?: Record<string, string>;
  values?: Values;
  formStamp: string | null;
}

async function formPage(
  data: Omit<Data, "formStamp">,
  init?: ResponseInit,
) {
  return page({ ...data, formStamp: await issueFormStamp() }, init);
}

export const handler = define.handlers<Data>({
  async GET(ctx) {
    ctx.state.title = "Create account";
    return await formPage({});
  },

  async POST(ctx) {
    const outcome = await signUp(await ctx.req.formData(), ctx.req, ctx.info);
    if (outcome instanceof Response) return outcome;

    const { init, ...answer } = outcome;
    return await formPage(answer, init);
  },
});

function FieldError(
  { errors, key }: { errors?: Record<string, string>; key: string },
) {
  if (!errors?.[key]) return null;
  return <span class="err">{errors[key]}</span>;
}

export default define.page<typeof handler>(function RegisterPage(props) {
  const { errors, values, formStamp } = props.data;
  return (
    <div class="container">
      <div class={`${styles.card} ${styles.single}`}>
        <div class={styles.panel}>
          <Eyebrow num="02" label="Create account" />
          <h2 class="h2 mt-16">Create your editor account.</h2>
          <p class="lede mt-16">
            Account creation is open. Stewardship of a category requires an
            additional editor application — that comes later.
          </p>
          {errors?.general
            ? <div class="banner error mt-24">{errors.general}</div>
            : null}
          <form method="POST" class={styles.form}>
            {formStamp
              ? <input type="hidden" name={STAMP_FIELD} value={formStamp} />
              : null}
            <div class={styles.decoy} aria-hidden="true">
              <label for={DECOY_FIELD}>Referral code</label>
              <input
                id={DECOY_FIELD}
                name={DECOY_FIELD}
                tabindex={-1}
                autocomplete="off"
              />
            </div>
            <div class="form-grid two">
              <div class="field">
                <label for="displayName">Display name</label>
                <input
                  class="input"
                  id="displayName"
                  name="displayName"
                  value={values?.displayName ?? ""}
                />
              </div>
              <div class="field">
                <label for="username">Handle</label>
                <input
                  class="input"
                  id="username"
                  name="username"
                  required
                  autocomplete="username"
                  value={values?.username ?? ""}
                />
                <FieldError errors={errors} key="username" />
              </div>
            </div>
            <div class="field">
              <label for="email">Email</label>
              <input
                class="input"
                id="email"
                name="email"
                type="email"
                required
                autocomplete="email"
                value={values?.email ?? ""}
              />
              <FieldError errors={errors} key="email" />
            </div>
            <div class="form-grid two">
              <div class="field">
                <label for="password">Password</label>
                <input
                  class="input"
                  id="password"
                  name="password"
                  type="password"
                  required
                  minLength={8}
                  autocomplete="new-password"
                />
                <FieldError errors={errors} key="password" />
              </div>
              <div class="field">
                <label for="confirmPassword">Confirm password</label>
                <input
                  class="input"
                  id="confirmPassword"
                  name="confirmPassword"
                  type="password"
                  required
                  autocomplete="new-password"
                />
                <FieldError errors={errors} key="confirmPassword" />
              </div>
            </div>
            <p class="hint">Minimum 8 characters.</p>
            <div class="row between">
              <button type="submit" class="btn">Create account →</button>
              <a class="btn link" href="/auth/login">Already have one?</a>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
});
