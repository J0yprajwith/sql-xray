--
-- PostgreSQL database dump
--

\restrict 65zptCaRPQpLCAcY1wfgXerEuadOWIwpNS5wMFbddSqhb9SA28gMBDjLp9pCdPu

-- Dumped from database version 16.16 (Ubuntu 16.16-0ubuntu0.24.04.1)
-- Dumped by pg_dump version 16.16 (Ubuntu 16.16-0ubuntu0.24.04.1)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: shop; Type: SCHEMA; Schema: -; Owner: postgres
--

CREATE SCHEMA shop;


ALTER SCHEMA shop OWNER TO postgres;

--
-- Name: mood; Type: TYPE; Schema: shop; Owner: postgres
--

CREATE TYPE shop.mood AS ENUM (
    'happy',
    'so, so'
);


ALTER TYPE shop.mood OWNER TO postgres;

--
-- Name: f(); Type: FUNCTION; Schema: shop; Owner: postgres
--

CREATE FUNCTION shop.f() RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN INSERT INTO shop.lines VALUES (1,1,'x',1,1); RETURN NEW; END; $$;


ALTER FUNCTION shop.f() OWNER TO postgres;

SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: customers; Type: TABLE; Schema: shop; Owner: postgres
--

CREATE TABLE shop.customers (
    id integer NOT NULL,
    "Full Name" character varying(80) NOT NULL,
    email text,
    active boolean DEFAULT true,
    joined timestamp with time zone,
    tags text[],
    mood shop.mood,
    big bigint,
    doc jsonb
);


ALTER TABLE shop.customers OWNER TO postgres;

--
-- Name: customers_id_seq; Type: SEQUENCE; Schema: shop; Owner: postgres
--

CREATE SEQUENCE shop.customers_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE shop.customers_id_seq OWNER TO postgres;

--
-- Name: customers_id_seq; Type: SEQUENCE OWNED BY; Schema: shop; Owner: postgres
--

ALTER SEQUENCE shop.customers_id_seq OWNED BY shop.customers.id;


--
-- Name: lines; Type: TABLE; Schema: shop; Owner: postgres
--

CREATE TABLE shop.lines (
    order_id bigint NOT NULL,
    line integer NOT NULL,
    sku character(6),
    qty smallint,
    price double precision
);


ALTER TABLE shop.lines OWNER TO postgres;

--
-- Name: order; Type: TABLE; Schema: shop; Owner: postgres
--

CREATE TABLE shop."order" (
    id bigint NOT NULL,
    customer_id integer,
    total numeric(10,2),
    placed date,
    note text,
    pic bytea,
    vat numeric GENERATED ALWAYS AS ((total * 0.18)) STORED
);


ALTER TABLE shop."order" OWNER TO postgres;

--
-- Name: order_id_seq; Type: SEQUENCE; Schema: shop; Owner: postgres
--

ALTER TABLE shop."order" ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME shop.order_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: v; Type: VIEW; Schema: shop; Owner: postgres
--

CREATE VIEW shop.v AS
 SELECT 1 AS one;


ALTER VIEW shop.v OWNER TO postgres;

--
-- Name: customers id; Type: DEFAULT; Schema: shop; Owner: postgres
--

ALTER TABLE ONLY shop.customers ALTER COLUMN id SET DEFAULT nextval('shop.customers_id_seq'::regclass);


--
-- Data for Name: customers; Type: TABLE DATA; Schema: shop; Owner: postgres
--

COPY shop.customers (id, "Full Name", email, active, joined, tags, mood, big, doc) FROM stdin;
1	Asha O'Neil	a@x.in	t	2026-01-01 21:34:05+00	{a,"b c"}	happy	9007199254740993	{"a": "x;y"}
2	Tab\there\nnew line \\ slash	\N	f	\N	\N	so, so	-5	\N
3	नीला ₹ 😀	\\N	\N	1999-12-31 00:00:00+00	{}	\N	\N	[]
\.


--
-- Data for Name: lines; Type: TABLE DATA; Schema: shop; Owner: postgres
--

COPY shop.lines (order_id, line, sku, qty, price) FROM stdin;
2	1	SKU001	1	0.3333333333333333
3	2	SKU002	2	0.6666666666666666
4	3	SKU003	3	1
5	4	SKU004	4	1.3333333333333333
6	5	SKU005	5	1.6666666666666667
7	6	SKU006	6	2
8	7	SKU007	0	2.3333333333333335
9	8	SKU008	1	2.6666666666666665
10	9	SKU000	2	3
11	10	SKU001	3	3.3333333333333335
12	11	SKU002	4	3.6666666666666665
13	12	SKU003	5	4
14	13	SKU004	6	4.333333333333333
15	14	SKU005	0	4.666666666666667
16	15	SKU006	1	5
17	16	SKU007	2	5.333333333333333
18	17	SKU008	3	5.666666666666667
19	18	SKU000	4	6
20	19	SKU001	5	6.333333333333333
21	20	SKU002	6	6.666666666666667
22	21	SKU003	0	7
23	22	SKU004	1	7.333333333333333
24	23	SKU005	2	7.666666666666667
25	24	SKU006	3	8
26	25	SKU007	4	8.333333333333334
27	26	SKU008	5	8.666666666666666
28	27	SKU000	6	9
29	28	SKU001	0	9.333333333333334
30	29	SKU002	1	9.666666666666666
31	30	SKU003	2	10
32	31	SKU004	3	10.333333333333334
33	32	SKU005	4	10.666666666666666
34	33	SKU006	5	11
35	34	SKU007	6	11.333333333333334
36	35	SKU008	0	11.666666666666666
37	36	SKU000	1	12
38	37	SKU001	2	12.333333333333334
39	38	SKU002	3	12.666666666666666
40	39	SKU003	4	13
1	40	SKU004	5	13.333333333333334
2	41	SKU005	6	13.666666666666666
3	42	SKU006	0	14
4	43	SKU007	1	14.333333333333334
5	44	SKU008	2	14.666666666666666
6	45	SKU000	3	15
7	46	SKU001	4	15.333333333333334
8	47	SKU002	5	15.666666666666666
9	48	SKU003	6	16
10	49	SKU004	0	16.333333333333332
11	50	SKU005	1	16.666666666666668
12	51	SKU006	2	17
13	52	SKU007	3	17.333333333333332
14	53	SKU008	4	17.666666666666668
15	54	SKU000	5	18
16	55	SKU001	6	18.333333333333332
17	56	SKU002	0	18.666666666666668
18	57	SKU003	1	19
19	58	SKU004	2	19.333333333333332
20	59	SKU005	3	19.666666666666668
21	60	SKU006	4	20
22	61	SKU007	5	20.333333333333332
23	62	SKU008	6	20.666666666666668
24	63	SKU000	0	21
25	64	SKU001	1	21.333333333333332
26	65	SKU002	2	21.666666666666668
27	66	SKU003	3	22
28	67	SKU004	4	22.333333333333332
29	68	SKU005	5	22.666666666666668
30	69	SKU006	6	23
31	70	SKU007	0	23.333333333333332
32	71	SKU008	1	23.666666666666668
33	72	SKU000	2	24
34	73	SKU001	3	24.333333333333332
35	74	SKU002	4	24.666666666666668
36	75	SKU003	5	25
37	76	SKU004	6	25.333333333333332
38	77	SKU005	0	25.666666666666668
39	78	SKU006	1	26
40	79	SKU007	2	26.333333333333332
1	80	SKU008	3	26.666666666666668
2	81	SKU000	4	27
3	82	SKU001	5	27.333333333333332
4	83	SKU002	6	27.666666666666668
5	84	SKU003	0	28
6	85	SKU004	1	28.333333333333332
7	86	SKU005	2	28.666666666666668
8	87	SKU006	3	29
9	88	SKU007	4	29.333333333333332
10	89	SKU008	5	29.666666666666668
11	90	SKU000	6	30
\.


--
-- Data for Name: order; Type: TABLE DATA; Schema: shop; Owner: postgres
--

COPY shop."order" (id, customer_id, total, placed, note, pic) FROM stdin;
1	2	7.35	2026-01-02		\N
2	3	14.70	2026-01-03	say "hi"; -- not a comment	\N
3	1	22.05	2026-01-04	/* nor this */ (	\N
4	2	29.40	2026-01-05	\N	\N
5	3	36.75	2026-01-06		\\x00ff10
6	1	44.10	2026-01-07	say "hi"; -- not a comment	\N
7	2	51.45	2026-01-08	/* nor this */ (	\N
8	3	58.80	2026-01-09	\N	\N
9	1	66.15	2026-01-10		\N
10	2	73.50	2026-01-11	say "hi"; -- not a comment	\\x00ff10
11	3	80.85	2026-01-12	/* nor this */ (	\N
12	1	88.20	2026-01-13	\N	\N
13	2	95.55	2026-01-14		\N
14	3	102.90	2026-01-15	say "hi"; -- not a comment	\N
15	1	110.25	2026-01-16	/* nor this */ (	\\x00ff10
16	2	117.60	2026-01-17	\N	\N
17	3	124.95	2026-01-18		\N
18	1	132.30	2026-01-19	say "hi"; -- not a comment	\N
19	2	139.65	2026-01-20	/* nor this */ (	\N
20	3	147.00	2026-01-21	\N	\\x00ff10
21	1	154.35	2026-01-22		\N
22	2	161.70	2026-01-23	say "hi"; -- not a comment	\N
23	3	169.05	2026-01-24	/* nor this */ (	\N
24	1	176.40	2026-01-25	\N	\N
25	2	183.75	2026-01-26		\\x00ff10
26	3	191.10	2026-01-27	say "hi"; -- not a comment	\N
27	1	198.45	2026-01-28	/* nor this */ (	\N
28	2	205.80	2026-01-29	\N	\N
29	3	213.15	2026-01-30		\N
30	1	220.50	2026-01-31	say "hi"; -- not a comment	\\x00ff10
31	2	227.85	2026-02-01	/* nor this */ (	\N
32	3	235.20	2026-02-02	\N	\N
33	1	242.55	2026-02-03		\N
34	2	249.90	2026-02-04	say "hi"; -- not a comment	\N
35	3	257.25	2026-02-05	/* nor this */ (	\\x00ff10
36	1	264.60	2026-02-06	\N	\N
37	2	271.95	2026-02-07		\N
38	3	279.30	2026-02-08	say "hi"; -- not a comment	\N
39	1	286.65	2026-02-09	/* nor this */ (	\N
40	2	294.00	2026-02-10	\N	\\x00ff10
\.


--
-- Name: customers_id_seq; Type: SEQUENCE SET; Schema: shop; Owner: postgres
--

SELECT pg_catalog.setval('shop.customers_id_seq', 3, true);


--
-- Name: order_id_seq; Type: SEQUENCE SET; Schema: shop; Owner: postgres
--

SELECT pg_catalog.setval('shop.order_id_seq', 40, true);


--
-- Name: customers customers_email_key; Type: CONSTRAINT; Schema: shop; Owner: postgres
--

ALTER TABLE ONLY shop.customers
    ADD CONSTRAINT customers_email_key UNIQUE (email);


--
-- Name: customers customers_pkey; Type: CONSTRAINT; Schema: shop; Owner: postgres
--

ALTER TABLE ONLY shop.customers
    ADD CONSTRAINT customers_pkey PRIMARY KEY (id);


--
-- Name: lines lines_pkey; Type: CONSTRAINT; Schema: shop; Owner: postgres
--

ALTER TABLE ONLY shop.lines
    ADD CONSTRAINT lines_pkey PRIMARY KEY (order_id, line);


--
-- Name: order order_pkey; Type: CONSTRAINT; Schema: shop; Owner: postgres
--

ALTER TABLE ONLY shop."order"
    ADD CONSTRAINT order_pkey PRIMARY KEY (id);


--
-- Name: lines_sku; Type: INDEX; Schema: shop; Owner: postgres
--

CREATE INDEX lines_sku ON shop.lines USING btree (sku, qty);


--
-- Name: order_placed_idx; Type: INDEX; Schema: shop; Owner: postgres
--

CREATE INDEX order_placed_idx ON shop."order" USING btree (placed);


--
-- Name: customers tr; Type: TRIGGER; Schema: shop; Owner: postgres
--

CREATE TRIGGER tr AFTER INSERT ON shop.customers FOR EACH ROW WHEN (false) EXECUTE FUNCTION shop.f();


--
-- Name: lines lines_order_id_fkey; Type: FK CONSTRAINT; Schema: shop; Owner: postgres
--

ALTER TABLE ONLY shop.lines
    ADD CONSTRAINT lines_order_id_fkey FOREIGN KEY (order_id) REFERENCES shop."order"(id);


--
-- Name: order order_customer_id_fkey; Type: FK CONSTRAINT; Schema: shop; Owner: postgres
--

ALTER TABLE ONLY shop."order"
    ADD CONSTRAINT order_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES shop.customers(id);


--
-- PostgreSQL database dump complete
--

\unrestrict 65zptCaRPQpLCAcY1wfgXerEuadOWIwpNS5wMFbddSqhb9SA28gMBDjLp9pCdPu

