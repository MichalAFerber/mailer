// The logos that /send can carry inside an email (`inline_logo`), by product slug.
//
// A client shows an image in the message at once, where it may hold back one on a web server
// until the reader asks for it. A product that is not here is refused, and neither the request
// nor the registry can name an image: adding one takes a reviewed change to this file. Each is a
// PNG of 52 px, for a sharp 26, and at most LOGO_BYTES, as it goes with every email (a test holds
// them to both).
export const LOGO_BYTES = 10 * 1024;

export const INLINE_LOGOS = new Map([
  // The product's own /icon-192.png, made smaller.
  ['fax_line',
    'iVBORw0KGgoAAAANSUhEUgAAADQAAAA0CAMAAADypuvZAAADAFBMVEVMaXHyd00OEhL0eE3/Dw/yd0zHQife8fqBgbX7fkTnZTSS' +
    'n7a9PR3IQibJQidMXXNVVVXj9PvIQibGQiVFWG7g8/vo9vxJW3HIQidEQ0tOX3YNERHIQiaTobYaGhpIWW8RERGQnrTyd0zyd0zz' +
    'eE3m9Pvq9/3l8viDkKXf8fpygJaTrsZhcIfzeE1LXHLo+/8SGRnJ3ekLERESEhIUFBT1eU7xdEv0e07PSy3pbkX7fU/ONBKya2XF' +
    'SS7QRCidISSZCAiXVWDRPh/JQyaeHx+fFBenICCbHBzXSixVZHzfXzyyMSK1MiNSY3tSY3lGWW9FV27j8vrIQifzeE3d7vja7Pbt' +
    '9vvZ7PbX6/Th7/fb7vfc7fbf7vfi8Pj/gFK/zdTiYj7LSCzs9vvm8vm1MiOeICC8z9jJOBvk8fjn8vrw9/zw9vzk8fno9Prf7/fh' +
    '8Pjj8fjWRinl8vl7q8Pu9vvZ7PXp8viYDxLA1eHAzdWGxufs9Pr////B1eNNjq690NjM3OuVz+7x+Pzz+f2saW7GgHSraW6Lyenq' +
    '9Pvk8PfXRyrb7PXr8/jx+/9+rcRIlLq9z9jW4ObO3evS3uWRzOx+weR3veB8v+KAwuVzut5lstnV3+XU3uWXDhG/1OGOy+uTzu3p' +
    '8/qNyuuCw+bn8vju9Plut9xBj7fS3uTGf3Pw9fp5vuF+wONwud3n8PfKRSlEkbj0eE3ORCiJx+iExOZ2u9/p8vfv+f88jbXK2+r1' +
    '/P/t+P71+f3i7vXBztXZ6/XHQSZqtNrJQydtttrl8Pf0+/94qcL3/P/GgHPJQif6e0/d7fZws9fq9fteqM7yeE3wdEpTo8rr9/7v' +
    'dEr+///d7fWPuc7e7PL0eU56u9x2uNpOmL3Z4ebQ3OPI2unF1OGiISC7yti5zNv6fE+2yNfV6fJnrtLb6vE0ha5Dh6na6vH9e09/' +
    'vd6a0/JCh6m0MiPdXjysbnTFOiCcFxjHhXnCfHGtw9KvxNLgTC6tICTRSy7oZUC7NCSgssWdsMPo8vnhIOJqAAAAlHRSTlMA/jb7' +
    'AXj+/QMEA6kDhvvmAfv7h+b7++b7BuQx4KkL5h2p/eD8+/v7qfuppKjgm/kU+ywpJfv7eJGE4Hn0TOBMefT5SPv53kjeqt3d/arw' +
    '8OD9///////////////////////////////////////////////////////////////////////////////////////+CapzdAAA' +
    'AAlwSFlzAAALEgAACxIB0t1+/AAABXVJREFUSMeVVl1MU2cYfr7T00PPoaWlLUKhlL+0TmeG+DPFYIxkzkC8gmUTNRhniRducy7Z' +
    'Zjbn1W7kQl2iZskQFzPdLpb0QqZzCYYoYHVqYFZqcJbWUfkrxwKH/kDp2UX/TqEk+N6cn/d7vuf5nu8973eAzMGheiuUNN4kOGyZ' +
    'aNWB07wBhoW8+d2c4ypwK+aiWcibNz+xaVtVK1fIQd4sa+yzdeUc160UxULeLCPP+mxdDdrWjAqppdqC8qar0ceQARDOWFUBBb1C' +
    'nsbGZ35rQ0MDk1GhbDEmKG+6Gm0A/s766MNyu2XAefCpoMgOpQ0iy2BU5AfyhcgDHYrDbTPcXGT5NbFBeVNvDMNQ0a1EC+wJXfpO' +
    'F2DoZZm4QJKHMXkM8hle5IEO5cErkxzjz7wmiTbG5Nn7fHSVLMQGYXG8OPB0lo5GM8lLx4RNh8NKlZZogT38r1aVIHE+xcTFMc0u' +
    'wpg84Q3CSP6wlshC7Gc9ln7nt3aJh7IlPC7CmDw6s0HLihgj7BrvoyN2i6PvhH2WEqNpRtByibZD7boCvUsEKfc9rgpM8UnnlaGI' +
    'lEkhXU9X2Kx3iQD8RYbhXCILsUfsloEn1udTXMwNWQYPdJVq14ggCIIQWaV8kMPKQv1BWAacJ+yCQozG3YvXaMNJqAhT6wlXcD2j' +
    'MQGjPdx2t1IV2+VU9ZJFPLWdugq/i4iJvRfLNS8YucEutpxGh+LwlUllKAKyBFM+5eIkOx4oV3eXpmqjbYZj/FQa5lBnuLxoNFda' +
    'WrmjRTVupTqu8JJVFZgDoSPypt4XCZ7w9sLbLxd9LabaV3erAvn2mPMnT0/SBGm+VQy6lUu+S6HUcrc0ayqlkGI3f1IS1+YJV2p9' +
    'ZoNBSAuDwezT1rnD6lgdCjurWBpjQLwOwnXMox2D+P5qGs/+k9jxaGPdzSqA1/IAXDIaAJpthKlt11Uau6dHRj927rogwXzurG9X' +
    'TQ/W1PUzavDalg4ANGAYshGmtlNXaew2GGCk/tzXiAUUvIJKN0lw6+EHOxcM6K7BzVK1xf4TAMjk+ft5wtR2hms880f7gd6K8YUB' +
    '7/S/zgdi95b2wddbRzS3ioGjXd5ND1UhKpS/8Y8QDRQQ5szx8Knfv7LeAWDJBoDimegaTfQ6Y3TWeLeU3QHuoK31VBvUGKoHaBSL' +
    'njmyt8TttqYWsnp8YdXjtzy6dd41HYl3VsZt9VTX08OVt2lEo2H/xFPxmpoFADho8no1fHm+ag+y723wAXZHXgx2bd9AxXieYV5G' +
    'zc/v6pmOnrexc7GIAPBSRp/RoSwZ3TahBxCJp1jb+eh01/skREc6FeCvi8VDEpuzxsfEXrNHt25YLwJAolOWiddp3A+BAkcA+B2K' +
    'eOSt9bI+H8mpnkXOPT03UYa1eYmcw49x5CpBI6AAgMhkfDYRgBFBBT9Z4t32HyUDwCc6agQAXoeQaGZ5icQBH4aME9RLM4R1w3oK' +
    'AI79Ipkw1Sx5NS/Gg6MBH8lWxdSFw0HQXCLHq3lph/UdS9nQiGies2hS5902MVycVrvHfPGGl3jBx683dguQASihSkOiyglTo/IG' +
    'v/i0jF/PheM39+9fzL0YKXn7wtGfI2ygzPGN5tPk4HOLQJLD58e5I78JtkKbGuBmvr7KJFtTOpO2+sL6vuSr57vPpvJnd95ikg/r' +
    '/6rWzqaY9OOpcQX9Wsms/QWvkvfjegkTbUb9xWTKvezJX99hppOgrMu+pT8UmcJ3OSu5T1QLLGQFYUELlWSiqMIvbSsgogqpBCh3' +
    'pKyQeu+9DIMGAcglz2VOQ7EjdwQEmpyX75SR7mQmG0D8cJX+p2QDADa5/zFN+wk0rFzrh14Ux4CRZZUZgHxCfNDw80H//9WCZUJ5' +
    'P34eAAAAAElFTkSuQmCC'],
]);
