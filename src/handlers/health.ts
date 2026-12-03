
export const handler = async () => {
  return {
    statusCode: 200,
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      success: true,
      application: "Organiza Minha Vida",
      service: "organiza-api",
      status: "operational",
      timestamp: new Date().toISOString()
    })
  };
};
