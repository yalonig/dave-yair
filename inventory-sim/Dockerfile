FROM node:22-alpine
WORKDIR /app
COPY sim.dat ./
RUN base64 -d sim.dat > sim.mjs && rm sim.dat
USER node
EXPOSE 4000
CMD ["node", "sim.mjs"]
