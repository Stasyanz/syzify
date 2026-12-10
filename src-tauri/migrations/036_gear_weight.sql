-- A bike's weight in kg (#361), for riding a route on a smart trainer (SIM,
-- #341): the physics model adds it to the rider's, and FE-C 0x37 sends it to
-- the trainer. NULL = not given.
ALTER TABLE gear ADD COLUMN weight_kg REAL;
