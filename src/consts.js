const HTTP_STATUS_CODE = {
  HTTP_STATUS_CODE_OK: 200,
  HTTP_STATUS_CODE_CREATED: 201,
  HTTP_STATUS_CODE_BAD_REQUEST: 400,
  HTTP_STATUS_CODE_UNAUTHORIZED: 401,
  HTTP_STATUS_CODE_FORBIDDEN: 403,
  HTTP_STATUS_CODE_NOT_FOUND: 404,
  HTTP_STATUS_CODE_INTERNAL_SERVER_ERROR: 500,
  HTTP_STATUS_CODE_NOT_IMPLEMENTED: 501,
};
const MYFIN = {
  DEFAULT_TRANSACTIONS_FETCH_LIMIT: 99999,
  TABLE_USERS: 'users',
  TABLE_USER_NOTES_JOIN: 'user_has_notes',
  TABLE_NOTES: 'note',
  TABLE_CATEGORIES: 'category',
  TABLE_NOTE_CATEGORIES_JOIN: 'note_has_categories',
  TRX_TYPES: {
    INCOME: 'I',
    EXPENSE: 'E',
    TRANSFER: 'T',
  },
  ACCOUNT_STATUS: {
    ACTIVE: 'Ativa',
    INACTIVE: 'Inativa',
  },
  ACCOUNT_TYPES: {
    CHECKING: 'CHEAC',
    SAVINGS: 'SAVAC',
    INVESTING: 'INVAC',
    CREDIT: 'CREAC',
    MEAL: 'MEALAC',
    WALLET: 'WALLET',
    OTHER: 'OTHAC',
  },
  CATEGORY_STATUS: {
    ACTIVE: 'Ativa',
    INACTIVE: 'Inativa',
  },
  // Categories MyFin manages itself, found by this key and never by name
  CATEGORY_SYSTEM_KEYS: {
    MARKET_CHANGES: 'market_changes',
  },
  TRX_TYPE_LABEL: {
    DEBIT: 'Débito',
    CREDIT: 'Crédito',
  },
  RULES: {
    MATCHING: {
      IGNORE: 'RULES_MATCHING_IGNORE',
    },
    OPERATOR: {
      IGNORE: 'IG',
      EQUALS: 'EQ',
      NOT_EQUALS: 'NEQ',
      CONTAINS: 'CONTAINS',
      NOT_CONTAINS: 'NOTCONTAINS',
    },
  },
  INVEST: {
    TRX_TYPE: {
      BUY: 'B',
      SELL: 'S',
      INCOME: 'I',
      COST: 'C',
    },
    ASSET_TYPE: {
      PPR: 'ppr',
      ETF: 'etf',
      CRYPTO: 'crypto',
      FIXED_INCOME: 'fixed',
      INDEX_FUNDS: 'index',
      INVESTMENT_FUNDS: 'if',
      P2P: 'p2p',
      STOCKS: 'stock',
    },
  },
  CURRENCIES: {
    EUR: {
      symbol: '€',
      code: 'EUR',
      name: 'Euro',
    },
    USD: {
      symbol: '$',
      code: 'USD',
      name: 'United States Dollar',
    },
    CHF: {
      symbol: 'CHF',
      code: 'CHF',
      name: 'Schweizer Franken',
    },
    BRL: {
      symbol: 'R$',
      code: 'BRL',
      name: 'Real Brasileiro',
    },
    GBP: {
      symbol: '£',
      code: 'GBP',
      name: 'Pound Sterling',
    },
    CAD: {
      symbol: 'C$',
      code: 'CAD',
      name: 'Dollar Canadien',
    },
    MXN: {
      symbol: 'MX$',
      code: 'MXN',
      name: 'Peso Mexicano',
    },
    JPY: {
      symbol: '¥',
      code: 'JPY',
      name: '日本円 (Nihon En)',
    },
    AUD: {
      symbol: 'A$',
      code: 'AUD',
      name: 'Australian Dollar',
    },
    INR: {
      symbol: '₹',
      code: 'INR',
      name: 'भारतीय रुपया (Bhāratīya Rupayā)',
    },
    DKK: {
      symbol: 'kr',
      code: 'DKK',
      name: 'Dansk Krone',
    },
    SEK: {
      symbol: 'kr',
      code: 'SEK',
      name: 'Svensk Krona',
    },
    NOK: {
      symbol: 'kr',
      code: 'NOK',
      name: 'Norsk Krone',
    },
    PLN: {
      symbol: 'zł',
      code: 'PLN',
      name: 'Polski Złoty',
    },
    ISK: {
      symbol: 'kr',
      code: 'ISK',
      name: 'Íslensk Króna',
    },
    CZK: {
      symbol: 'Kč',
      code: 'CZK',
      name: 'Česká Koruna',
    },
    HUF: {
      symbol: 'Ft',
      code: 'HUF',
      name: 'Magyar Forint',
    },
    RON: {
      symbol: 'lei',
      code: 'RON',
      name: 'Leu Românesc',
    },
    CNY: {
      symbol: '¥',
      code: 'CNY',
      name: '人民币 (Chinese Yuan)',
    },
    SGD: {
      symbol: 'S$',
      code: 'SGD',
      name: 'Singapore Dollar',
    },
    MYR: {
      symbol: 'RM',
      code: 'MYR',
      name: 'Ringgit Malaysia',
    },
    IDR: {
      symbol: 'Rp',
      code: 'IDR',
      name: 'Rupiah Indonesia',
    },
    THB: {
      symbol: '฿',
      code: 'THB',
      name: 'บาทไทย (Thai Baht)',
    },
    PHP: {
      symbol: '₱',
      code: 'PHP',
      name: 'Philippine Peso',
    },
    VND: {
      symbol: '₫',
      code: 'VND',
      name: 'Đồng Việt Nam',
    },
    MMK: {
      symbol: 'K',
      code: 'MMK',
      name: 'Myanmar Kyat',
    },
    KHR: {
      symbol: '៛',
      code: 'KHR',
      name: 'Cambodian Riel',
    },
    LAK: {
      symbol: '₭',
      code: 'LAK',
      name: 'Lao Kip',
    },
    BND: {
      symbol: 'B$',
      code: 'BND',
      name: 'Brunei Dollar',
    },
  },
  GOALS: {
    MATCH_TYPE: {
      RELATIVE: 'relative',
      ABSOLUTE: 'absolute',
    },
  },
};

const COLOR_GRADIENTS = [
  'red-gradient',
  'blue-gradient',
  'green-gradient',
  'orange-gradient',
  'dark-gray-gradient',
  'purple-gradient',
  'pink-gradient',
  'dark-blue-gradient',
  'brown-gradient',
  'light-green-gradient',
  'dark-red-gradient',
  'yellow-gradient',
  'roseanna-gradient',
  'mauve-gradient',
  'lush-gradient',
  'pale-wood-gradient',
  'aubergine-gradient',
  'orange-coral-gradient',
  'decent-gradient',
  'dusk-gradient',
];

const DEFAULT_CATEGORY_ICON_KEY = 'category';

const CATEGORY_ICON_KEYS = [
  DEFAULT_CATEGORY_ICON_KEY,
  'home',
  'rent',
  'groceries',
  'restaurant',
  'fast_food',
  'coffee',
  'travel',
  'car',
  'health',
  'fitness',
  'sports',
  'debts',
  'banking',
  'cash',
  'investments',
  'education',
  'parking',
  'freelancing',
  'taxes',
  'auto_maintenance',
  'repairs',
  'home_repairs',
  'fines',
  'tolls',
  'gifts',
  'charity',
  'pets',
  'entertainment',
  'music',
  'games',
  'hotel',
  'public_transport',
  'utilities',
  'internet',
  'subscriptions',
  'phone',
  'fuel',
  'pharmacy',
  'childcare',
  'shopping',
  'clothing',
  'salary',
  'insurance',
  'personal_care',
  'books',
  'electronics',
  'streaming',
  'events',
  'tickets',
  'laundry',
  'bar',
  'bakery',
  'business',
  'compost',
  'recycling',
  'pedal_bike',
  'two_wheeler',
  'beach',
  'waves',
  'pool',
  'surfing',
  'holiday_village',
  'umbrella',
  'cottage',
  'villa',
  'kitesurfing',
  'wc',
  'diversity',
  'people',
  'family',
  'luggage',
];

const normalizeCategoryIconKey = (iconKey) =>
  CATEGORY_ICON_KEYS.includes(iconKey) ? iconKey : DEFAULT_CATEGORY_ICON_KEY;

// Goals reuse the category icons, plus a goal-only target icon used when none is chosen.
const DEFAULT_GOAL_ICON_KEY = 'goal';

const GOAL_ICON_KEYS = [DEFAULT_GOAL_ICON_KEY, ...CATEGORY_ICON_KEYS];

// Every colour key the web and Android apps can draw.
const GOAL_COLOR_GRADIENTS = [
  ...COLOR_GRADIENTS,
  'light-gray-gradient',
  'dull-gradient',
  'aqua-color',
  'blue-color',
  'green-color',
  'teal-color',
  'coral-color',
  'yellow-color',
  'orange-color',
  'pale-color',
  'pink-color',
  'brown-color',
  'red-color',
];

// Goals with no saved colour get one of these, picked from the goal id so it never changes.
const GOAL_AUTO_COLOR_GRADIENTS = [
  'blue-color',
  'teal-color',
  'pink-color',
  'orange-color',
  'green-color',
  'coral-color',
  'aqua-color',
  'yellow-color',
];

const resolveGoalIconKey = (iconKey) =>
  GOAL_ICON_KEYS.includes(iconKey) ? iconKey : DEFAULT_GOAL_ICON_KEY;

const resolveGoalColorGradient = (colorGradient, goalId) =>
  GOAL_COLOR_GRADIENTS.includes(colorGradient)
    ? colorGradient
    : GOAL_AUTO_COLOR_GRADIENTS[Number(BigInt(goalId) % BigInt(GOAL_AUTO_COLOR_GRADIENTS.length))];

export {
  HTTP_STATUS_CODE,
  MYFIN,
  COLOR_GRADIENTS,
  CATEGORY_ICON_KEYS,
  DEFAULT_CATEGORY_ICON_KEY,
  normalizeCategoryIconKey,
  DEFAULT_GOAL_ICON_KEY,
  GOAL_ICON_KEYS,
  GOAL_COLOR_GRADIENTS,
  GOAL_AUTO_COLOR_GRADIENTS,
  resolveGoalIconKey,
  resolveGoalColorGradient,
};