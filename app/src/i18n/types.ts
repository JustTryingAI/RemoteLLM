/** Plural forms by Intl.PluralRules category. English needs one/other, Russian one/few/many. */
export type PluralForms = Partial<Record<Intl.LDMLPluralRule, string>>;
export type Phrase = string | PluralForms;

/**
 * Same keys as the English dictionary; a plain string stays a string, a plural stays plural forms.
 * Used with `satisfies` in every translation, so a missing or extra key is a type error.
 */
export type Dict<T> = { [K in keyof T]: T[K] extends string ? string : PluralForms };
