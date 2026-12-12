// The rows in the sample shop. Pure, so a self-test can build the same
// database in Node and check the tour's numbers (sampleDatabase.ts makes the
// real file).

/** What the tour asks the agent to do, and what "Run it yourself" runs. */
export const SAMPLE_PROMPT = 'Move every customer in France to Germany.';
export const SAMPLE_SQL = "UPDATE customers SET country = 'DE' WHERE country = 'FR';";
export const SAMPLE_FRENCH_CUSTOMERS = 13;
/** The table that change is in, which the sample opens on. */
export const SAMPLE_TABLE = 'customers';
export const SAMPLE_NAME = 'Sample shop';


const FIRST = [
    'Ada', 'Bruno', 'Chloé', 'Dmitri', 'Elena', 'Farid', 'Greta', 'Hugo', 'Inès', 'Jonas',
    'Keiko', 'Luca', 'Maya', 'Nadia', 'Oscar', 'Priya', 'Quentin', 'Rosa', 'Samir', 'Tara',
    'Umar', 'Vera', 'Wen', 'Ximena', 'Yusuf', 'Zoé', 'Amir', 'Beatriz', 'Camille', 'Diego',
    'Emma', 'Felix', 'Giulia', 'Henrik', 'Isla', 'Jamal', 'Klara', 'Léo', 'Mina', 'Noah',
];
const LAST = [
    'Martin', 'Silva', 'Dubois', 'Ivanov', 'Rossi', 'Haddad', 'Berg', 'Laurent', 'Moreau', 'Weber',
    'Tanaka', 'Bianchi', 'Cohen', 'Karimi', 'Lindqvist', 'Patel', 'Girard', 'Romero', 'Nasser', 'Kelly',
    'Farouk', 'Novak', 'Zhang', 'Ortiz', 'Demir', 'Lefèvre', 'Rahimi', 'Costa', 'Bernard', 'Herrera',
    'Fischer', 'Wagner', 'Conti', 'Olsen', 'Murray', 'Okafor', 'Schmidt', 'Roux', 'Aziz', 'Brown',
];
// 13 in France, the rest spread over six other countries.
const COUNTRIES = [
    'FR', 'DE', 'FR', 'GB', 'IT', 'FR', 'ES', 'FR', 'NL', 'DE',
    'FR', 'IT', 'US', 'FR', 'SE', 'GB', 'FR', 'ES', 'FR', 'US',
    'DE', 'FR', 'NL', 'ES', 'FR', 'FR', 'GB', 'IT', 'FR', 'US',
    'DE', 'SE', 'FR', 'NL', 'GB', 'US', 'DE', 'ES', 'SE', 'IT',
];
/** What that change does, row by row, for the first screen to show before it is made. */
export const SAMPLE_CHANGE = {
    column: 'country',
    from: 'FR',
    to: 'DE',
    ids: COUNTRIES.flatMap((country, i) => (country === 'FR' ? [i + 1] : [])),
    tableRows: FIRST.length,
};
const PLANS = ['free', 'pro', 'team'];
const STATUSES = ['shipped', 'shipped', 'shipped', 'pending', 'refunded'];
const PRODUCTS: [string, number][] = [
    ['Notebook', 12],
    ['Desk lamp', 45],
    ['Headphones', 129],
    ['Backpack', 79],
    ['Water bottle', 18],
    ['Keyboard', 95],
    ['Coffee beans', 16],
    ['Monitor stand', 59],
];

const quote = (value: string): string => `'${value.replace(/'/g, "''")}'`;

/** The statements that fill an empty file. Deterministic, so every copy is the same. */
export function sampleStatements(): string[] {
    const statements = [
        `CREATE TABLE customers (
            id INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            email TEXT NOT NULL UNIQUE,
            country TEXT NOT NULL,
            plan TEXT NOT NULL DEFAULT 'free',
            created_at TEXT NOT NULL
        )`,
        `CREATE TABLE products (
            id INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            price REAL NOT NULL
        )`,
        `CREATE TABLE orders (
            id INTEGER PRIMARY KEY,
            customer_id INTEGER NOT NULL REFERENCES customers(id),
            product_id INTEGER NOT NULL REFERENCES products(id),
            quantity INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL,
            ordered_at TEXT NOT NULL
        )`,
        'CREATE INDEX orders_customer_idx ON orders(customer_id)',
        'CREATE INDEX customers_country_idx ON customers(country)',
    ];

    const customers = FIRST.map((first, i) => {
        const last = LAST[i];
        const email = `${first}.${last}`
            .normalize('NFD')
            .replace(/[̀-ͯ]/g, '')
            .toLowerCase();
        const day = String((i % 28) + 1).padStart(2, '0');
        const month = String((i % 11) + 1).padStart(2, '0');
        return `(${i + 1}, ${quote(`${first} ${last}`)}, ${quote(`${email}@example.com`)}, ${quote(COUNTRIES[i])}, ${quote(PLANS[i % 3])}, '2026-${month}-${day}')`;
    });
    statements.push(`INSERT INTO customers (id, name, email, country, plan, created_at) VALUES ${customers.join(', ')}`);

    const products = PRODUCTS.map(([name, price], i) => `(${i + 1}, ${quote(name)}, ${price})`);
    statements.push(`INSERT INTO products (id, name, price) VALUES ${products.join(', ')}`);

    const orders: string[] = [];
    for (let i = 0; i < 90; i++) {
        const customer = ((i * 7) % FIRST.length) + 1;
        const product = ((i * 3) % PRODUCTS.length) + 1;
        const quantity = (i % 3) + 1;
        const day = String((i % 28) + 1).padStart(2, '0');
        const month = String((i % 11) + 1).padStart(2, '0');
        orders.push(`(${i + 1}, ${customer}, ${product}, ${quantity}, ${quote(STATUSES[i % STATUSES.length])}, '2026-${month}-${day}')`);
    }
    statements.push(`INSERT INTO orders (id, customer_id, product_id, quantity, status, ordered_at) VALUES ${orders.join(', ')}`);
    return statements;
}
